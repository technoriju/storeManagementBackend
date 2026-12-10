import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../../infrastructure/data-access/prisma/prisma.service";
import { CreatePurchaseDto } from "./dto/create-purchase.dto";
import { UpdatePurchaseDto } from "./dto/update-purchase.dto";
import { recalculateSupplierBalance } from "../suppliers/suppliers.service";
import {
  applyStockDelta,
  attachProductUnits,
  isStockedStatus,
  lineBaseQuantity,
  lockAndReload,
  normalizeStatus,
  requireWarehouseId,
  resolveLineUnit,
  reverseAverageCost,
  round4,
  strictStockEnabled,
  updateAverageCost,
} from "../inventory/stock-ledger.helper";
import {
  derivePaymentState,
  validateDocumentTotals,
} from "../../common/money/document-totals";
import { applyAdvance, linkAmount } from "../payments/allocation.helper";
import { normalizePaymentMethod } from "../payments/payment-types";
import { voidPayments } from "../payments/payment-void.helper";

/** Permission required to change a supplier's running balance from a purchase (audit SAL-02). */
export const SUPPLIER_BALANCE_PERMISSION = "suppliers:adjust_balance";

/** `undefined` user = internal call and is allowed; an HTTP user needs the permission. */
export function canAdjustSupplierBalance(
  user?: { permissions?: string[] } | null,
): boolean {
  if (user === undefined) return true;
  const perms = user?.permissions || [];
  return perms.includes("*") || perms.includes(SUPPLIER_BALANCE_PERMISSION);
}

@Injectable()
export class PurchasesService {
  constructor(private prisma: PrismaService) {}

  async create(
    createPurchaseDto: CreatePurchaseDto,
    user?: { permissions?: string[] } | null,
  ) {
    const {
      items,
      paymentAmount,
      paymentMethod,
      advancePayment,
      showPreviousBalance,
      previousDue,
      balanceAdjustment,
      supplierName,
      clientRequestId,
      ...purchaseData
    } = createPurchaseDto as any;

    if (!Array.isArray(items) || items.length === 0) {
      throw new BadRequestException(
        "A purchase must contain at least one item",
      );
    }
    for (const k of [
      "grandTotal",
      "subTotal",
      "paid",
      "due",
      "paymentAmount",
    ]) {
      const v = k === "paymentAmount" ? paymentAmount : purchaseData[k];
      if (v !== undefined && v !== null && Number(v) < 0)
        throw new BadRequestException(`${k} cannot be negative`);
    }
    const shipping = validateDocumentTotals(
      { ...purchaseData, items },
      "Purchase",
    );
    const status = normalizeStatus(purchaseData.status, "purchase");

    // Backend uniqueness protection for repeated create requests
    if (clientRequestId) {
      const existing = await this.prisma.purchase.findFirst({
        where: { clientRequestId, deletedAt: null },
        include: this.purchaseInclude,
      });
      if (existing) {
        try {
          return await this.findOne(existing.id);
        } catch (_) {
          return this.formatPurchase(existing);
        }
      }
    }

    let created: any;
    try {
      created = await this.prisma.$transaction(async (tx) => {
        // 1. Units: stock is held in the base unit (audit SAL-04)
        const resolvedItems: any[] = [];
        for (const item of items) {
          const prodId = BigInt(item.productId);
          const product: any = await tx.product.findUnique({
            where: { id: prodId },
            include: { productUnits: { include: { unit: true } } },
          });
          if (!product || product.deletedAt)
            throw new NotFoundException(`Product ${item.productId} not found`);
          const unit = resolveLineUnit(product, item);
          resolvedItems.push({
            ...item,
            productId: prodId,
            productUnitId: unit.productUnitId,
            unitId: unit.unitId,
            unitType: unit.unitType,
            conversionRate: unit.conversionRate,
            baseQuantity: unit.baseQuantity,
            unit: item.unit || item.unitName || null,
          });
        }

        // 2. Foreign keys (audit SAL-05 / PUR-04)
        const resolvedWarehouseId = await requireWarehouseId(
          tx,
          purchaseData.warehouseId,
        );

        let resolvedBranchId: number | null = null;
        if (purchaseData.branchId) {
          const br = await tx.branch.findUnique({
            where: { id: purchaseData.branchId },
          });
          if (!br)
            throw new BadRequestException(
              `Branch ${purchaseData.branchId} not found`,
            );
          resolvedBranchId = br.id;
        }

        const resolvedSupplierId = await this.resolveSupplierId(
          tx,
          purchaseData.supplierId,
          supplierName,
        );

        // Same supplier bill entered twice (audit PUR-04)
        if (resolvedSupplierId && purchaseData.invoiceNumber) {
          const dup = await tx.purchase.findFirst({
            where: {
              supplierId: resolvedSupplierId,
              invoiceNumber: String(purchaseData.invoiceNumber),
              deletedAt: null,
            },
            select: { id: true },
          });
          if (dup) {
            throw new ConflictException(
              `Bill ${purchaseData.invoiceNumber} from this supplier is already recorded`,
            );
          }
        }

        // Supplier balance adjustment: explicit, and only with permission (audit SAL-02)
        let adjDelta = 0;
        let storedPreviousDue =
          previousDue !== undefined ? Number(previousDue) : 0;
        if (resolvedSupplierId && Boolean(showPreviousBalance)) {
          const currentSupp: any = await (tx as any).supplier.findUnique({
            where: { id: resolvedSupplierId },
            select: { outstandingBalance: true },
          });
          const priorBal = Number(currentSupp?.outstandingBalance || 0);
          adjDelta =
            balanceAdjustment !== undefined && balanceAdjustment !== null
              ? Number(balanceAdjustment)
              : 0;
          if (Math.abs(adjDelta) > 0.001) {
            if (!canAdjustSupplierBalance(user)) {
              throw new ForbiddenException(
                `Changing a supplier's previous balance requires the '${SUPPLIER_BALANCE_PERMISSION}' permission`,
              );
            }
          } else {
            const enteredPrev =
              Number(previousDue || 0) - Number(advancePayment || 0);
            if (Math.abs(enteredPrev - priorBal) > 0.001) {
              storedPreviousDue = Number(
                (priorBal + Number(advancePayment || 0)).toFixed(2),
              );
            }
          }
        }

        const grandTotalNum = Number(purchaseData.grandTotal || 0);
        const paidVal =
          purchaseData.paid !== undefined
            ? Number(purchaseData.paid)
            : Number(paymentAmount || 0);
        const { due: dueVal, paymentStatus: payStatus } = derivePaymentState(
          grandTotalNum,
          paidVal,
        );

        // 3. Create Purchase
        const purchase = await tx.purchase.create({
          data: {
            invoiceNumber: purchaseData.invoiceNumber,
            subTotal: Number(purchaseData.subTotal || 0),
            taxTotal: Number(purchaseData.taxTotal || 0),
            discountTotal: Number(purchaseData.discountTotal || 0),
            shipping,
            grandTotal: grandTotalNum,
            clientRequestId: clientRequestId || null,
            branchId: resolvedBranchId,
            warehouseId: resolvedWarehouseId,
            supplierId: resolvedSupplierId,
            status,
            purchaseDate: new Date(purchaseData.purchaseDate),
            paid: paidVal,
            due: dueVal,
            previousDue: storedPreviousDue,
            advancePayment:
              advancePayment !== undefined ? Number(advancePayment) : 0,
            showPreviousBalance: Boolean(showPreviousBalance),
            paymentStatus: payStatus,
            notes: purchaseData.notes || null,
            items: {
              create: resolvedItems.map((item) => ({
                productId: item.productId,
                productUnitId: item.productUnitId,
                quantity: item.quantity,
                unitPrice: item.unitPrice,
                discount: item.discount || 0,
                taxAmount: item.taxAmount || 0,
                total: item.total,
                unit: item.unit,
                unitType: item.unitType,
                conversionRate: item.conversionRate,
                baseQuantity: item.baseQuantity,
              })),
            },
          },
          include: { items: true },
        });

        // 4. Stock in (posted statuses only) + weighted average cost
        if (resolvedWarehouseId && isStockedStatus(purchase.status)) {
          for (const item of resolvedItems) {
            await this.receiveLine(
              tx,
              purchase.id,
              resolvedWarehouseId,
              item,
              "PURCHASE",
            );
          }
        }

        // 5. Advance + fresh payment (payments are never split or edited - audit PAY-01)
        const advPaymentVal =
          advancePayment !== undefined ? Number(advancePayment) : 0;
        const isAdvanceApplied = Boolean(
          showPreviousBalance && advPaymentVal > 0,
        );
        let advUsed = isAdvanceApplied
          ? Math.min(advPaymentVal, grandTotalNum)
          : 0;
        advUsed =
          resolvedSupplierId && advUsed > 0
            ? await applyAdvance(
                tx,
                "purchase",
                resolvedSupplierId,
                purchase.id,
                advUsed,
              )
            : 0;

        const targetPay =
          paymentAmount !== undefined && Number(paymentAmount) > 0
            ? Number(paymentAmount)
            : Number(paidVal || 0);
        const validPayAmount = Math.max(
          0,
          Number((targetPay - advUsed).toFixed(2)),
        );
        if (validPayAmount > 0) {
          const payment = await tx.payment.create({
            data: {
              paymentDate: new Date(),
              amount: validPayAmount,
              paymentMethod: normalizePaymentMethod(paymentMethod),
              referenceNumber: purchase.invoiceNumber,
              type: "pay",
              supplierId: resolvedSupplierId,
            },
          });
          await tx.purchasePayment.create({
            data: {
              purchaseId: purchase.id,
              paymentId: payment.id,
              allocatedAmount: validPayAmount,
            },
          });
        }

        if (
          resolvedSupplierId &&
          Boolean(showPreviousBalance) &&
          Math.abs(adjDelta) > 0.001
        ) {
          await tx.payment.create({
            data: {
              paymentDate: new Date(),
              amount: Math.abs(adjDelta),
              paymentMethod: "adjustment",
              referenceNumber: purchase.invoiceNumber,
              type: adjDelta > 0 ? "receive" : "pay",
              notes: `Mutual balance adjustment (${adjDelta > 0 ? "+" : "-"}Rs ${Math.abs(adjDelta).toFixed(2)}) on ${purchase.invoiceNumber}`,
              supplierId: resolvedSupplierId,
            },
          });
        }

        if (resolvedSupplierId) {
          await recalculateSupplierBalance(tx, resolvedSupplierId);
        }

        return purchase;
      });
    } catch (err: any) {
      if (clientRequestId && err?.code === "P2002") {
        const existing = await this.prisma.purchase.findFirst({
          where: { clientRequestId, deletedAt: null },
          include: this.purchaseInclude,
        });
        if (existing) {
          try {
            return await this.findOne(existing.id);
          } catch (_) {
            return this.formatPurchase(existing);
          }
        }
      }
      throw err;
    }

    try {
      return await this.findOne(created.id);
    } catch (_) {
      return this.formatPurchase(created);
    }
  }

  /** Supplier for a purchase: a sent id must exist; a bare name must match exactly one supplier. */
  private async resolveSupplierId(
    tx: any,
    supplierId: any,
    supplierName?: string,
  ): Promise<number | null> {
    if (
      supplierId !== undefined &&
      supplierId !== null &&
      Number(supplierId) > 0
    ) {
      const supp = await tx.supplier.findUnique({
        where: { id: Number(supplierId) },
      });
      if (!supp || supp.deletedAt)
        throw new BadRequestException(`Supplier ${supplierId} not found`);
      return supp.id;
    }
    const name = supplierName ? String(supplierName).trim() : "";
    if (!name) return null;
    const matches = await tx.supplier.findMany({
      where: { name, deletedAt: null },
      select: { id: true },
      take: 2,
    });
    if (matches.length === 1) return matches[0].id;
    throw new BadRequestException(
      matches.length === 0
        ? `Supplier '${name}' not found`
        : `More than one supplier is named '${name}'; send supplierId`,
    );
  }

  /** Stock-in for one purchase line: average cost first (needs the on-hand before), then stock. */
  private async receiveLine(
    tx: any,
    purchaseId: bigint,
    warehouseId: number,
    item: any,
    type: string,
  ) {
    const baseQty = Number(item.baseQuantity);
    const netCost = Math.max(
      0,
      Number(item.total || 0) - Number(item.taxAmount || 0),
    );
    await updateAverageCost(tx, item.productId, baseQty, netCost);
    await applyStockDelta(tx, {
      productId: item.productId,
      warehouseId,
      delta: baseQty,
    });
    await tx.stockTransaction.create({
      data: {
        productId: item.productId,
        warehouseId,
        transactionType: type,
        referenceId: `PURCHASE-${purchaseId}`,
        unitId: item.unitId ?? item.productUnit?.unitId ?? null,
        unitQuantity: Number(item.quantity),
        baseQuantity: baseQty,
      },
    });
    await tx.product.update({
      where: { id: item.productId },
      data: { version: { increment: 1 }, updatedAt: new Date() },
    });
  }

  /** Stock-out of a previously received line (reversal / cancel). */
  private async unreceiveLine(
    tx: any,
    purchaseId: bigint,
    warehouseId: number,
    item: any,
    baseQty: number,
    type: string,
  ) {
    if (!(baseQty > 0)) return;
    // Take this line's cost back out of the weighted average (audit PUR-02);
    // same net cost per unit that receiveLine added.
    const fullBaseQty = lineBaseQuantity(item);
    if (fullBaseQty > 0) {
      const netCost = Math.max(
        0,
        Number(item.total || 0) - Number(item.taxAmount || 0),
      );
      await reverseAverageCost(
        tx,
        item.productId,
        round4(baseQty),
        netCost / fullBaseQty,
      );
    }
    await applyStockDelta(tx, {
      productId: item.productId,
      warehouseId,
      delta: -round4(baseQty),
      strict: strictStockEnabled(),
    });
    await tx.stockTransaction.create({
      data: {
        productId: item.productId,
        warehouseId,
        transactionType: type,
        referenceId: `PURCHASE-${purchaseId}`,
        unitId: item.productUnit?.unitId ?? null,
        unitQuantity: -Number(item.quantity),
        baseQuantity: -round4(baseQty),
      },
    });
    await tx.product.update({
      where: { id: item.productId },
      data: { version: { increment: 1 }, updatedAt: new Date() },
    });
  }

  private readonly purchaseInclude = {
    supplier: true,
    warehouse: true,
    branch: true,
    items: {
      include: {
        product: {
          include: {
            baseUnit: true,
            subUnit: true,
            brand: true,
            category: true,
            subCategory: true,
          },
        },
        productUnit: {
          include: {
            unit: true,
          },
        },
      },
    },
    payments: { include: { payment: true } },
  };

  private formatPurchase(purchase: any) {
    if (!purchase) return purchase;
    if (!purchase.items || !Array.isArray(purchase.items)) return purchase;

    const formattedItems = purchase.items.map((item: any) => {
      if (!item.product) return item;
      const prod = item.product;
      const unitName = prod.baseUnit?.name ?? null;
      const brandName = prod.brand?.name ?? null;
      const subUnitName = prod.subUnit?.name ?? null;
      const categoryName = prod.category?.name ?? null;
      const subCategoryName = prod.subCategory?.name ?? null;

      const cRate = Number(
        item.conversionRate ??
          prod.conversionRate ??
          item.productUnit?.conversionFactor ??
          1,
      );
      const baseRef = Number(
        prod.purchasePrice ||
          prod.cost ||
          prod.wholesalePrice ||
          prod.retailPrice ||
          0,
      );
      const subRef = cRate > 0 ? baseRef / cRate : baseRef;
      const uPrice = Number(item.unitPrice || item.unitCost || 0);
      const isPriceCloserToSub = Boolean(
        cRate > 1 &&
        subUnitName &&
        baseRef > 0 &&
        Math.abs(uPrice - subRef) < Math.abs(uPrice - baseRef),
      );

      const puUnitName =
        !item.productUnit?.unit?.deletedAt && !item.productUnit?.deletedAt
          ? item.productUnit?.unit?.name
          : null;
      let effectiveUnit = item.unit || item.unitName || puUnitName || null;
      if (
        effectiveUnit &&
        effectiveUnit.trim().toLowerCase() === "piece" &&
        unitName &&
        unitName.trim().toLowerCase() === "pices"
      ) {
        effectiveUnit = unitName;
      }
      let effectiveUnitType: "base" | "sub" | null = null;

      if (effectiveUnit) {
        if (
          subUnitName &&
          effectiveUnit.trim().toLowerCase() ===
            subUnitName.trim().toLowerCase()
        ) {
          effectiveUnitType = "sub";
        } else if (
          unitName &&
          effectiveUnit.trim().toLowerCase() === unitName.trim().toLowerCase()
        ) {
          effectiveUnitType = isPriceCloserToSub ? "sub" : "base";
          if (isPriceCloserToSub && subUnitName) effectiveUnit = subUnitName;
        } else {
          effectiveUnitType = isPriceCloserToSub
            ? "sub"
            : item.unitType === "base" || item.unitType === "sub"
              ? item.unitType
              : "base";
          if (effectiveUnitType === "sub" && subUnitName && !effectiveUnit)
            effectiveUnit = subUnitName;
        }
      } else {
        effectiveUnitType = isPriceCloserToSub
          ? "sub"
          : item.unitType === "base" || item.unitType === "sub"
            ? item.unitType
            : "base";
        effectiveUnit =
          effectiveUnitType === "sub"
            ? subUnitName || "Pcs"
            : unitName || "Unit";
      }

      return {
        ...item,
        unitName: effectiveUnit,
        unit: effectiveUnit,
        unitType: effectiveUnitType,
        baseUnitName: unitName,
        brandName: item.brandName ?? brandName,
        subUnitName: item.subUnitName ?? subUnitName,
        conversionRate: cRate,
        product: {
          ...prod,
          unitName,
          baseUnitName: unitName,
          brandName,
          subUnitName,
          categoryName,
          subCategoryName,
        },
      };
    });

    return {
      ...purchase,
      items: formattedItems,
    };
  }

  async findAll(query?: any) {
    const where: Prisma.PurchaseWhereInput = { deletedAt: null };

    if (query?.supplierId) {
      where.supplierId = Number(query.supplierId);
    }
    if (query?.status) {
      where.status = String(query.status);
    }
    if (query?.paymentStatus) {
      where.paymentStatus = String(query.paymentStatus);
    }
    if (query?.search && String(query.search).trim()) {
      const q = String(query.search).trim();
      where.OR = [
        { invoiceNumber: { contains: q } },
        { status: { contains: q } },
        { paymentStatus: { contains: q } },
        { notes: { contains: q } },
        { supplier: { name: { contains: q } } },
      ];
    }

    const hasPagination =
      query?.page !== undefined || query?.limit !== undefined;
    const page = Math.max(1, Number(query?.page || 1));
    const limit = Math.max(1, Number(query?.limit || 10));
    const skip = (page - 1) * limit;

    const [total, purchases] = await Promise.all([
      hasPagination
        ? this.prisma.purchase.count({ where })
        : Promise.resolve(0),
      this.prisma.purchase.findMany({
        where,
        include: this.purchaseInclude,
        orderBy: [
          { purchaseDate: "desc" },
          { createdAt: "desc" },
          { id: "desc" },
        ],
        ...(hasPagination ? { skip, take: limit } : {}),
      }),
    ]);

    const mapped = purchases.map((purchase) => this.formatPurchase(purchase));

    if (hasPagination) {
      return {
        data: mapped,
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      };
    }

    return mapped;
  }

  async findOne(id: any) {
    let purchaseId: bigint | null = null;
    try {
      if (typeof id === "bigint") {
        purchaseId = id;
      } else if (/^\d+$/.test(String(id).trim())) {
        purchaseId = BigInt(String(id).trim());
      }
    } catch (_) {}

    const idStr = String(id).trim();
    const item = await this.prisma.purchase.findFirst({
      where: {
        deletedAt: null,
        OR: [
          ...(purchaseId !== null ? [{ id: purchaseId }] : []),
          { invoiceNumber: idStr },
        ],
      },
      include: this.purchaseInclude,
    });
    if (!item) {
      throw new NotFoundException("Purchase not found");
    }
    return this.formatPurchase(item);
  }

  async update(
    id: any,
    updatePurchaseDto: UpdatePurchaseDto,
    user?: { permissions?: string[] } | null,
  ) {
    if (!canAdjustSupplierBalance(user)) {
      updatePurchaseDto = { ...updatePurchaseDto } as UpdatePurchaseDto;
      delete (updatePurchaseDto as any).previousDue;
      delete (updatePurchaseDto as any).advancePayment;
      delete (updatePurchaseDto as any).showPreviousBalance;
    }

    let purchaseId: bigint | null = null;
    try {
      if (typeof id === "bigint") {
        purchaseId = id;
      } else if (/^\d+$/.test(String(id).trim())) {
        purchaseId = BigInt(String(id).trim());
      }
    } catch (_) {}

    const idStr = String(id).trim();
    const invNum = updatePurchaseDto.invoiceNumber
      ? String(updatePurchaseDto.invoiceNumber).trim()
      : null;
    const existing: any = await this.prisma.purchase.findFirst({
      where: {
        deletedAt: null,
        OR: [
          ...(purchaseId !== null ? [{ id: purchaseId }] : []),
          { invoiceNumber: idStr },
          ...(invNum ? [{ invoiceNumber: invNum }] : []),
        ],
      },
      include: {
        items: {
          where: { deletedAt: null },
          include: {
            productUnit: true,
          },
        },
      },
    });
    if (!existing) {
      throw new NotFoundException("Purchase not found");
    }
    const targetPurchaseId = existing.id;

    const {
      items,
      paymentAmount,
      paymentMethod,
      supplierName,
      balanceAdjustment,
      clientRequestId,
      ...purchaseData
    } = updatePurchaseDto as any;
    const hasItems = Array.isArray(items);

    for (const k of [
      "grandTotal",
      "subTotal",
      "paid",
      "due",
      "paymentAmount",
      "taxTotal",
      "discountTotal",
      "shipping",
    ]) {
      const v = k === "paymentAmount" ? paymentAmount : purchaseData[k];
      if (v !== undefined && v !== null && Number(v) < 0)
        throw new BadRequestException(`${k} cannot be negative`);
    }
    if (purchaseData.status !== undefined)
      purchaseData.status = normalizeStatus(purchaseData.status, "purchase");
    if (hasItems && items.length === 0)
      throw new BadRequestException(
        "A purchase must contain at least one item",
      );

    const totalsTouched = [
      "subTotal",
      "taxTotal",
      "discountTotal",
      "grandTotal",
      "shipping",
    ].some((k) => purchaseData[k] !== undefined);
    let shipping: number | undefined;
    if (hasItems || totalsTouched) {
      const header = {
        subTotal: purchaseData.subTotal ?? existing.subTotal,
        taxTotal: purchaseData.taxTotal ?? existing.taxTotal,
        discountTotal: purchaseData.discountTotal ?? existing.discountTotal,
        grandTotal: purchaseData.grandTotal ?? existing.grandTotal,
        shipping:
          purchaseData.shipping ??
          (purchaseData.grandTotal === undefined
            ? existing.shipping
            : undefined),
      };
      shipping = validateDocumentTotals(
        { ...header, items: hasItems ? items : existing.items },
        "Purchase",
      );
    }

    const activeReturns = await this.prisma.purchaseReturn.count({
      where: { purchaseId: targetPurchaseId, deletedAt: null },
    });
    const warehouseChanging =
      purchaseData.warehouseId !== undefined &&
      purchaseData.warehouseId !== null &&
      Number(purchaseData.warehouseId) !== existing.warehouseId;
    if (activeReturns > 0 && (hasItems || warehouseChanging)) {
      throw new ConflictException(
        "This purchase has returns. Its items and warehouse can no longer be edited; record a return instead.",
      );
    }

    const created = await this.prisma.$transaction(async (tx) => {
      // Concurrent updates of the same purchase must not both move stock: lock the row and read
      // the stored purchase again inside the transaction (same as sales update).
      const existing: any = await lockAndReload(
        tx,
        "Purchase",
        targetPurchaseId,
        () =>
          tx.purchase.findFirst({
            where: { id: targetPurchaseId, deletedAt: null },
            include: {
              items: {
                where: { deletedAt: null },
                include: {
                  productUnit: true,
                },
              },
            },
          }),
      );
      if (!existing) throw new NotFoundException("Purchase not found");

      const resolvedWarehouseId: number | null =
        purchaseData.warehouseId !== undefined &&
        purchaseData.warehouseId !== null
          ? await requireWarehouseId(tx, purchaseData.warehouseId)
          : (existing.warehouseId ?? (await requireWarehouseId(tx, null)));
      const oldWarehouseId: number | null =
        existing.warehouseId || resolvedWarehouseId;
      const isOldStocked = isStockedStatus(existing.status);
      const isNewStocked = isStockedStatus(
        purchaseData.status || existing.status,
      );

      if (hasItems) {
        const resolvedItems: any[] = [];
        for (const item of items) {
          const prodId = BigInt(item.productId);
          const product: any = await tx.product.findUnique({
            where: { id: prodId },
            include: { productUnits: { include: { unit: true } } },
          });
          if (!product || product.deletedAt)
            throw new NotFoundException(`Product ${item.productId} not found`);
          const unit = resolveLineUnit(product, item);
          resolvedItems.push({
            ...item,
            productId: prodId,
            productUnitId: unit.productUnitId,
            unitId: unit.unitId,
            unitType: unit.unitType,
            conversionRate: unit.conversionRate,
            baseQuantity: unit.baseQuantity,
            unit: item.unit || item.unitName || null,
          });
        }

        // 1. Take out exactly what the old lines put in (strict: goods may already be sold - PUR-05)
        if (isOldStocked && oldWarehouseId) {
          for (const oldItem of existing.items) {
            await this.unreceiveLine(
              tx,
              existing.id,
              oldWarehouseId,
              oldItem,
              lineBaseQuantity(oldItem),
              "PURCHASE_UPDATE_REVERSAL",
            );
          }
        }
        // 2. Receive the new lines
        if (isNewStocked && resolvedWarehouseId) {
          for (const newItem of resolvedItems) {
            await this.receiveLine(
              tx,
              existing.id,
              resolvedWarehouseId,
              newItem,
              "PURCHASE_UPDATE",
            );
          }
        }

        await tx.purchaseItem.deleteMany({
          where: { purchaseId: targetPurchaseId },
        });
        await tx.purchaseItem.createMany({
          data: resolvedItems.map((item) => ({
            purchaseId: targetPurchaseId,
            productId: item.productId,
            productUnitId: item.productUnitId,
            quantity: Number(item.quantity),
            unitPrice: Number(item.unitPrice),
            discount: Number(item.discount || 0),
            taxAmount: Number(item.taxAmount || 0),
            total: Number(item.total),
            unit: item.unit,
            unitType: item.unitType,
            conversionRate: item.conversionRate,
            baseQuantity: item.baseQuantity,
          })),
        });
      } else if (isOldStocked !== isNewStocked) {
        for (const oldItem of existing.items) {
          const baseQty = lineBaseQuantity(oldItem);
          if (isOldStocked && oldWarehouseId) {
            await this.unreceiveLine(
              tx,
              existing.id,
              oldWarehouseId,
              oldItem,
              baseQty,
              "PURCHASE_CANCELLED",
            );
          } else if (isNewStocked && resolvedWarehouseId) {
            await this.receiveLine(
              tx,
              existing.id,
              resolvedWarehouseId,
              { ...oldItem, baseQuantity: baseQty },
              "PURCHASE",
            );
          }
        }
      } else if (
        isOldStocked &&
        isNewStocked &&
        oldWarehouseId &&
        resolvedWarehouseId &&
        oldWarehouseId !== resolvedWarehouseId
      ) {
        // Warehouse change on a received purchase: move the goods
        for (const oldItem of existing.items) {
          const baseQty = lineBaseQuantity(oldItem);
          await this.unreceiveLine(
            tx,
            existing.id,
            oldWarehouseId,
            oldItem,
            baseQty,
            "PURCHASE_WAREHOUSE_MOVE_OUT",
          );
          await applyStockDelta(tx, {
            productId: oldItem.productId,
            warehouseId: resolvedWarehouseId,
            delta: round4(baseQty),
          });
          await tx.stockTransaction.create({
            data: {
              productId: oldItem.productId,
              warehouseId: resolvedWarehouseId,
              transactionType: "PURCHASE_WAREHOUSE_MOVE_IN",
              referenceId: `PURCHASE-${existing.id}`,
              unitId: oldItem.productUnit?.unitId ?? null,
              unitQuantity: Number(oldItem.quantity),
              baseQuantity: round4(baseQty),
            },
          });
        }
      }

      // Header fields
      const updateData: any = {};
      if (purchaseData.subTotal !== undefined)
        updateData.subTotal = Number(purchaseData.subTotal);
      if (purchaseData.taxTotal !== undefined)
        updateData.taxTotal = Number(purchaseData.taxTotal);
      if (purchaseData.discountTotal !== undefined)
        updateData.discountTotal = Number(purchaseData.discountTotal);
      if (purchaseData.grandTotal !== undefined)
        updateData.grandTotal = Number(purchaseData.grandTotal);
      if (shipping !== undefined) updateData.shipping = shipping;
      if (purchaseData.paid !== undefined)
        updateData.paid = Number(purchaseData.paid);
      if (purchaseData.status !== undefined)
        updateData.status = purchaseData.status;
      if (purchaseData.notes !== undefined)
        updateData.notes = purchaseData.notes;
      if (purchaseData.previousDue !== undefined)
        updateData.previousDue = Number(purchaseData.previousDue);
      if (purchaseData.advancePayment !== undefined)
        updateData.advancePayment = Number(purchaseData.advancePayment);
      if (purchaseData.showPreviousBalance !== undefined)
        updateData.showPreviousBalance = Boolean(
          purchaseData.showPreviousBalance,
        );
      if (purchaseData.warehouseId !== undefined)
        updateData.warehouseId = resolvedWarehouseId;
      if (purchaseData.branchId !== undefined) {
        let bId: number | null = null;
        if (purchaseData.branchId) {
          const br = await tx.branch.findUnique({
            where: { id: Number(purchaseData.branchId) },
          });
          if (!br)
            throw new BadRequestException(
              `Branch ${purchaseData.branchId} not found`,
            );
          bId = br.id;
        }
        updateData.branchId = bId;
      }
      if (purchaseData.supplierId !== undefined || supplierName) {
        updateData.supplierId = await this.resolveSupplierId(
          tx,
          purchaseData.supplierId,
          supplierName,
        );
      }
      if (purchaseData.purchaseDate !== undefined)
        updateData.purchaseDate = new Date(purchaseData.purchaseDate);
      if (purchaseData.invoiceNumber !== undefined)
        updateData.invoiceNumber = String(purchaseData.invoiceNumber);

      // Payments follow 'paid'. Only the payment taken with this bill (reference = bill number) is
      // edited; advances and payments recorded elsewhere are never changed here (audit PUR-01).
      const supplierForPayment =
        updateData.supplierId !== undefined
          ? updateData.supplierId
          : existing.supplierId;
      const allLinks = await tx.purchasePayment.findMany({
        where: { purchaseId: targetPurchaseId, deletedAt: null },
        include: { payment: true },
      });
      const activeLinks = allLinks.filter(
        (l: any) => l.payment && !l.payment.deletedAt,
      );
      const isOwn = (l: any) =>
        l.payment.referenceNumber === existing.invoiceNumber;
      const ownLinks = activeLinks.filter(isOwn);
      const otherApplied = activeLinks
        .filter((l: any) => !isOwn(l))
        .reduce((s: number, l: any) => s + linkAmount(l), 0);

      // A renamed bill keeps its own payment: new or kept payments carry the new bill number
      const billNo = updateData.invoiceNumber ?? existing.invoiceNumber;

      if (purchaseData.paid !== undefined) {
        // Payments recorded elsewhere are not edited here, so paid cannot drop below them: the
        // bill would show a larger due than the supplier ledger.
        if (Number(purchaseData.paid) + 0.005 < otherApplied) {
          throw new BadRequestException(
            `Paid ${Number(purchaseData.paid).toFixed(2)} is less than the ${otherApplied.toFixed(2)} already paid on this bill through other payments (advance / Payments screen). Edit or delete those payments instead.`,
          );
        }
        const freshTarget = Math.max(
          0,
          Number((Number(purchaseData.paid) - otherApplied).toFixed(2)),
        );
        const dropOwn = async (l: any) => {
          await tx.purchasePayment.update({
            where: { id: l.id },
            data: { deletedAt: new Date() },
          });
          await tx.payment.update({
            where: { id: l.paymentId },
            data: { deletedAt: new Date() },
          });
        };
        if (freshTarget <= 0) {
          for (const l of ownLinks) await dropOwn(l);
        } else if (ownLinks.length > 0) {
          const primary = ownLinks[0];
          await tx.payment.update({
            where: { id: primary.paymentId },
            data: {
              amount: freshTarget,
              ...(paymentMethod
                ? { paymentMethod: normalizePaymentMethod(paymentMethod) }
                : {}),
              supplierId: supplierForPayment,
              updatedAt: new Date(),
            },
          });
          await tx.purchasePayment.update({
            where: { id: primary.id },
            data: { allocatedAmount: freshTarget },
          });
          for (let i = 1; i < ownLinks.length; i++) await dropOwn(ownLinks[i]);
        } else {
          const payment = await tx.payment.create({
            data: {
              paymentDate: updateData.purchaseDate || new Date(),
              amount: freshTarget,
              paymentMethod: normalizePaymentMethod(paymentMethod),
              referenceNumber: billNo,
              type: "pay",
              supplierId: supplierForPayment,
            },
          });
          await tx.purchasePayment.create({
            data: {
              purchaseId: targetPurchaseId,
              paymentId: payment.id,
              allocatedAmount: freshTarget,
            },
          });
        }
      } else if (paymentAmount !== undefined && Number(paymentAmount) > 0) {
        const payAmt = Number(paymentAmount);
        const payment = await tx.payment.create({
          data: {
            paymentDate: new Date(),
            amount: payAmt,
            paymentMethod: normalizePaymentMethod(paymentMethod),
            referenceNumber: billNo,
            type: "pay",
            supplierId: supplierForPayment,
          },
        });
        await tx.purchasePayment.create({
          data: {
            purchaseId: targetPurchaseId,
            paymentId: payment.id,
            allocatedAmount: payAmt,
          },
        });
        updateData.paid = Number(
          (Number(existing.paid || 0) + payAmt).toFixed(2),
        );
      }
      if (billNo !== existing.invoiceNumber && ownLinks.length > 0) {
        await tx.payment.updateMany({
          where: {
            id: { in: ownLinks.map((l: any) => l.paymentId) },
            deletedAt: null,
          },
          data: { referenceNumber: billNo },
        });
      }

      // due / paymentStatus always derived (audit SAL-03)
      const returns = await tx.purchaseReturn.findMany({
        where: { purchaseId: targetPurchaseId, deletedAt: null },
        select: { totalAmount: true },
      });
      const returned = returns.reduce(
        (s: number, r: any) => s + Number(r.totalAmount || 0),
        0,
      );
      const finalGrand =
        updateData.grandTotal !== undefined
          ? updateData.grandTotal
          : Number(existing.grandTotal || 0);
      const finalPaid =
        updateData.paid !== undefined
          ? updateData.paid
          : Number(existing.paid || 0);
      Object.assign(
        updateData,
        derivePaymentState(finalGrand, finalPaid, returned),
      );

      const updated = await tx.purchase.update({
        where: { id: targetPurchaseId },
        data: updateData,
        include: this.purchaseInclude,
      });

      if (existing.supplierId) {
        await recalculateSupplierBalance(tx, existing.supplierId);
      }
      if (
        updateData.supplierId &&
        updateData.supplierId !== existing.supplierId
      ) {
        await recalculateSupplierBalance(tx, updateData.supplierId);
      }

      return updated;
    });

    try {
      return await this.findOne(targetPurchaseId);
    } catch (_) {
      return this.formatPurchase(created);
    }
  }

  async remove(id: any) {
    let purchaseId: bigint | null = null;
    try {
      if (typeof id === "bigint") {
        purchaseId = id;
      } else if (/^\d+$/.test(String(id).trim())) {
        purchaseId = BigInt(String(id).trim());
      }
    } catch (_) {}

    const idStr = String(id).trim();
    const existing = await this.prisma.purchase.findFirst({
      where:
        purchaseId !== null
          ? { id: purchaseId, deletedAt: null }
          : { invoiceNumber: idStr, deletedAt: null },
      include: {
        items: {
          where: { deletedAt: null },
          include: {
            productUnit: true,
          },
        },
      },
    });
    if (!existing) {
      throw new NotFoundException("Purchase not found");
    }

    return this.prisma.$transaction(async (tx) => {
      // Claim the row first so two concurrent deletes cannot both reverse stock
      const claimed = await tx.purchase.updateMany({
        where: { id: existing.id, deletedAt: null },
        data: { deletedAt: new Date() },
      });
      if (!claimed || claimed.count !== 1)
        throw new NotFoundException("Purchase not found");

      let targetWarehouseId = existing.warehouseId;
      if (!targetWarehouseId)
        targetWarehouseId = await requireWarehouseId(tx, null);

      // Quantity already sent back through purchase returns is not taken out again
      const returnedBaseQtyByProduct = new Map<string, number>();
      if (tx.purchaseReturnItem?.findMany) {
        const retItems = await attachProductUnits(
          tx,
          await tx.purchaseReturnItem.findMany({
            where: {
              purchaseReturn: { purchaseId: existing.id, deletedAt: null },
              deletedAt: null,
            },
          }),
        );
        for (const r of retItems as any[]) {
          const key = r.productId.toString();
          returnedBaseQtyByProduct.set(
            key,
            (returnedBaseQtyByProduct.get(key) || 0) + lineBaseQuantity(r),
          );
        }
      }

      const existingItems: any[] = (existing as any).items || [];
      if (
        isStockedStatus(existing.status) &&
        targetWarehouseId &&
        existingItems.length > 0
      ) {
        for (const item of existingItems) {
          const fullBaseQty = lineBaseQuantity(item);
          const key = item.productId.toString();
          const alreadyReturned = Math.min(
            fullBaseQty,
            returnedBaseQtyByProduct.get(key) || 0,
          );
          returnedBaseQtyByProduct.set(
            key,
            (returnedBaseQtyByProduct.get(key) || 0) - alreadyReturned,
          );
          await this.unreceiveLine(
            tx,
            existing.id,
            targetWarehouseId,
            item,
            fullBaseQty - alreadyReturned,
            "PURCHASE_CANCELLED",
          );
        }
      }

      if (tx.purchaseReturn?.updateMany) {
        // Cash refunds received for this bill's returns go with them
        const returns: any[] = tx.purchaseReturn.findMany
          ? await tx.purchaseReturn.findMany({
              where: { purchaseId: existing.id, deletedAt: null },
              select: { returnNumber: true },
            })
          : [];
        const numbers = (returns || [])
          .map((r) => r.returnNumber)
          .filter(Boolean);
        if (numbers.length > 0 && existing.supplierId) {
          await voidPayments(tx, {
            referenceNumber: { in: numbers },
            supplierId: existing.supplierId,
            type: "receive",
          });
        }
        await tx.purchaseReturn.updateMany({
          where: { purchaseId: existing.id, deletedAt: null },
          data: { deletedAt: new Date() },
        });
      }
      if (tx.purchaseReturnItem?.updateMany) {
        await tx.purchaseReturnItem.updateMany({
          where: { purchaseReturn: { purchaseId: existing.id } },
          data: { deletedAt: new Date() },
        });
      }
      if (tx.purchaseItem?.updateMany) {
        await tx.purchaseItem.updateMany({
          where: { purchaseId: existing.id },
          data: { deletedAt: new Date() },
        });
      }

      // Payments: soft-delete only the payment(s) taken with this bill; un-link advances and payments
      // recorded elsewhere so the supplier keeps that credit. Never touch other parties' payments.
      if (tx.purchasePayment?.findMany) {
        const links: any[] = await tx.purchasePayment.findMany({
          where: { purchaseId: existing.id, deletedAt: null },
          include: { payment: true },
        });
        const isOwn = (l: any) =>
          !l.payment || l.payment.referenceNumber === existing.invoiceNumber;
        const ownIds = links.filter(isOwn).map((l) => l.paymentId);
        const otherLinkIds = links.filter((l) => !isOwn(l)).map((l) => l.id);
        if (ownIds.length > 0) {
          await voidPayments(tx, { id: { in: ownIds } });
        }
        if (otherLinkIds.length > 0) {
          await tx.purchasePayment.deleteMany({
            where: { id: { in: otherLinkIds } },
          });
        }
      }
      if (
        existing.invoiceNumber &&
        existing.supplierId &&
        tx.payment?.updateMany
      ) {
        // balance-adjustment rows created for this bill (not linked through PurchasePayment)
        await tx.payment.updateMany({
          where: {
            referenceNumber: existing.invoiceNumber,
            supplierId: existing.supplierId,
            paymentMethod: "adjustment",
            deletedAt: null,
          },
          data: { deletedAt: new Date() },
        });
      }
      if (tx.purchasePayment?.updateMany) {
        await tx.purchasePayment.updateMany({
          where: { purchaseId: existing.id },
          data: { deletedAt: new Date() },
        });
      }

      if (existing.supplierId) {
        await recalculateSupplierBalance(tx, existing.supplierId);
      }

      return {
        id: existing.id.toString(),
        invoiceNumber: existing.invoiceNumber,
        status: "DELETED",
        message: "Purchase deleted successfully",
      };
    });
  }
}
