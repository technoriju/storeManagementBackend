import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { resolveInterState } from "../../common/gst";
import {
  assertYearOpen,
  financialYearOf,
  financialYearRange,
} from "../../common/financial-year";
import {
  linkSourceDocument,
  unlinkSourceDocument,
} from "../../common/converted-document";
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
import {
  allocateToOpenDocuments,
  isAdjustment,
  linkAmount,
  lockParties,
  money,
} from "../payments/allocation.helper";
import { attachCashReceived } from "../payments/cash-received.helper";
import {
  cashOf,
  loadDocumentPayments,
  moneyDate,
  moveBillMoney,
  ownBillPayments,
  recordBalanceAdjustment,
  releaseOtherDocuments,
  renumberPayments,
  resolveEditedCash,
  settleDocument,
} from "../payments/settlement.helper";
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
      cashReceived,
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
      "cashReceived",
    ]) {
      const v = (createPurchaseDto as any)[k];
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
        await lockParties(tx, "purchase", [purchaseData.supplierId]);
        await assertYearOpen(tx, purchaseData.purchaseDate);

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
          await this.assertNewBill(
            tx,
            resolvedSupplierId,
            String(purchaseData.invoiceNumber),
            new Date(purchaseData.purchaseDate),
          );
        }

        // Supplier balance adjustment: explicit, and only with permission (audit SAL-02). The
        // previous due and the advance shown on the bill come from the ledger, not from what the
        // app remembered.
        const grandTotalNum = Number(purchaseData.grandTotal || 0);
        let adjDelta = 0;
        let previousDueVal = Number(previousDue || 0);
        let advanceVal = Number(advancePayment || 0);
        // What the app counted as covered by the advance: that part was not paid in cash
        const claimedAdvance =
          resolvedSupplierId && Boolean(showPreviousBalance)
            ? Math.min(Math.max(0, advanceVal), grandTotalNum)
            : 0;
        if (resolvedSupplierId && Boolean(showPreviousBalance)) {
          const currentSupp: any = await (tx as any).supplier.findUnique({
            where: { id: resolvedSupplierId },
            select: { outstandingBalance: true },
          });
          adjDelta = Number(balanceAdjustment || 0);
          if (Math.abs(adjDelta) > 0.001 && !canAdjustSupplierBalance(user)) {
            throw new ForbiddenException(
              `Changing a supplier's previous balance requires the '${SUPPLIER_BALANCE_PERMISSION}' permission`,
            );
          }
          const prior = money(
            Number(currentSupp?.outstandingBalance || 0) + adjDelta,
          );
          previousDueVal = Math.max(0, prior);
          advanceVal = Math.min(Math.max(0, advanceVal), Math.max(0, -prior));
        }

        // Cash paid with the bill: the full amount less what the advance was said to cover
        const targetPay =
          paymentAmount !== undefined && Number(paymentAmount) > 0
            ? Number(paymentAmount)
            : Number(purchaseData.paid || 0);
        const cash =
          cashReceived !== undefined && cashReceived !== null
            ? money(cashReceived)
            : Math.max(0, money(targetPay - claimedAdvance));
        const paidVal = Math.min(cash, grandTotalNum);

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
            ...derivePaymentState(grandTotalNum, paidVal),
            previousDue: previousDueVal,
            advancePayment: advanceVal,
            showPreviousBalance: Boolean(showPreviousBalance),
            notes: purchaseData.notes || null,
            isInterState: await resolveInterState(
              tx,
              purchaseData.isInterState,
              await this.supplierGstin(tx, resolvedSupplierId),
            ),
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

        await linkSourceDocument(
          tx,
          "purchaseOrder",
          purchaseData.purchaseOrderId,
          purchase.id,
        );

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

        // 5. Record the (already authorised) supplier balance adjustment
        if (resolvedSupplierId && Math.abs(adjDelta) > 0.001) {
          await recordBalanceAdjustment(tx, "purchase", {
            doc: purchase,
            partyId: resolvedSupplierId,
            amount: adjDelta,
          });
        }

        // 6. Advance and cash (payments are never split - audit PAY-01)
        const settledPaid = await settleDocument(tx, "purchase", {
          doc: purchase,
          payments: { own: [], others: [] },
          partyId: resolvedSupplierId,
          billTotal: grandTotalNum,
          posted: isStockedStatus(purchase.status),
          cash,
          advance: claimedAdvance > 0 ? advanceVal : undefined,
          paymentMethod,
          paymentDate: moneyDate(purchase.purchaseDate),
        });
        if (Math.abs(settledPaid - paidVal) > 0.001) {
          await tx.purchase.update({
            where: { id: purchase.id },
            data: {
              paid: settledPaid,
              ...derivePaymentState(grandTotalNum, settledPaid),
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

  /** A supplier uses a bill number once in a financial year; in the next year the numbers start again. */
  private async assertNewBill(
    tx: any,
    supplierId: number,
    invoiceNumber: string,
    purchaseDate: Date,
    exceptId?: bigint,
  ) {
    const dup = await tx.purchase.findFirst({
      where: {
        supplierId,
        invoiceNumber,
        deletedAt: null,
        purchaseDate: financialYearRange(financialYearOf(purchaseDate)),
        ...(exceptId !== undefined && { id: { not: exceptId } }),
      },
      select: { id: true },
    });
    if (dup && dup.id !== exceptId)
      throw new ConflictException(
        `Bill ${invoiceNumber} from this supplier is already recorded`,
      );
  }

  private async supplierGstin(tx: any, id: number | null) {
    if (!id) return null;
    const row = await tx.supplier.findUnique({
      where: { id },
      select: { gstin: true },
    });
    return row?.gstin ?? null;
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
    payments: { where: { deletedAt: null }, include: { payment: true } },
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
      // Only old rows (without baseQuantity) need the unit guessed from the price
      const isPriceCloserToSub = Boolean(
        item.baseQuantity == null &&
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

    await attachCashReceived(this.prisma, "purchase", purchases);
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
    const find = (where: Prisma.PurchaseWhereInput) =>
      this.prisma.purchase.findFirst({
        where: { ...where, deletedAt: null },
        include: this.purchaseInclude,
        orderBy: { id: "desc" },
      });
    // The id wins over a bill whose number happens to look like that id. A number can come back
    // every financial year: the newest bill is meant.
    const item =
      (purchaseId !== null ? await find({ id: purchaseId }) : null) ??
      (await find({ invoiceNumber: idStr }));
    if (!item) {
      throw new NotFoundException("Purchase not found");
    }
    await attachCashReceived(this.prisma, "purchase", [item]);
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
    const find = (where: Prisma.PurchaseWhereInput) =>
      this.prisma.purchase.findFirst({
        where: { ...where, deletedAt: null },
        include: {
          items: {
            where: { deletedAt: null },
            include: {
              productUnit: true,
            },
          },
        },
        orderBy: { id: "desc" },
      });
    // The id wins: two suppliers can use the same bill number, so the number is only for a bill
    // the app does not know the id of yet
    const byId = purchaseId !== null ? await find({ id: purchaseId }) : null;
    // A deleted bill: last year's bill with the same number must not be changed instead of it
    const isDeleted =
      !byId &&
      purchaseId !== null &&
      (await this.prisma.purchase.findFirst({
        where: { id: purchaseId, deletedAt: { not: null } },
        select: { id: true },
      }));
    const existing: any =
      byId ??
      (isDeleted
        ? null
        : ((await find({ invoiceNumber: idStr })) ??
          (invNum ? await find({ invoiceNumber: invNum }) : null)));
    if (!existing) {
      throw new NotFoundException("Purchase not found");
    }
    const targetPurchaseId = existing.id;
    const storedSupplierId = existing.supplierId;

    const {
      items,
      paymentAmount,
      paymentMethod,
      supplierName,
      balanceAdjustment,
      cashReceived,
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
      "cashReceived",
    ]) {
      const v = (updatePurchaseDto as any)[k];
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
      await lockParties(tx, "purchase", [
        storedSupplierId,
        purchaseData.supplierId,
      ]);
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
      // An order that was never received is in no year yet: only its new date counts
      await assertYearOpen(
        tx,
        isStockedStatus(existing.status) ? existing.purchaseDate : null,
        purchaseData.purchaseDate ?? existing.purchaseDate,
      );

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
      if (typeof purchaseData.isInterState === "boolean")
        updateData.isInterState = purchaseData.isInterState;
      else if (
        updateData.supplierId !== undefined &&
        updateData.supplierId !== (existing.supplierId ?? null)
      )
        updateData.isInterState = await resolveInterState(
          tx,
          undefined,
          await this.supplierGstin(tx, updateData.supplierId),
        );
      if (purchaseData.purchaseDate !== undefined)
        updateData.purchaseDate = new Date(purchaseData.purchaseDate);
      if (purchaseData.invoiceNumber !== undefined)
        updateData.invoiceNumber = String(purchaseData.invoiceNumber);

      // Payments follow the edited bill. Advances and payments recorded elsewhere are never edited
      // here, only un-linked when the bill does not need them (audit PUR-01).
      const partyId: number | null =
        updateData.supplierId !== undefined
          ? updateData.supplierId
          : (existing.supplierId ?? null);
      const partyChanged = partyId !== (existing.supplierId ?? null);
      const grandTotalNum = Number(
        updateData.grandTotal ?? existing.grandTotal ?? 0,
      );
      // A renamed bill keeps its own payment: new or kept payments carry the new bill number
      const billNo = updateData.invoiceNumber ?? existing.invoiceNumber;
      const billDate = updateData.purchaseDate ?? existing.purchaseDate;
      if (
        partyId &&
        (partyChanged ||
          billNo !== existing.invoiceNumber ||
          (updateData.purchaseDate &&
            financialYearOf(billDate) !==
              financialYearOf(existing.purchaseDate)))
      ) {
        await this.assertNewBill(
          tx,
          partyId,
          billNo,
          billDate,
          targetPurchaseId,
        );
      }
      const advanceClaimOf = (show: any, advance: any, total: number) =>
        show ? Math.min(Math.max(0, Number(advance || 0)), total) : 0;
      const storedAdvanceClaim = advanceClaimOf(
        existing.showPreviousBalance,
        existing.advancePayment,
        Number(existing.grandTotal || 0),
      );
      const advanceClaim = advanceClaimOf(
        updateData.showPreviousBalance ?? existing.showPreviousBalance,
        updateData.advancePayment ?? existing.advancePayment,
        grandTotalNum,
      );

      // A corrected previous balance moves the supplier's balance by the difference to what the
      // bill already shows, so sending the same edit again changes nothing.
      let adjDelta = 0;
      if (
        partyId &&
        canAdjustSupplierBalance(user) &&
        Math.abs(Number(balanceAdjustment || 0)) > 0.001
      ) {
        const shown = (d: any) =>
          Number(d.previousDue || 0) - Number(d.advancePayment || 0);
        adjDelta = partyChanged
          ? Number(balanceAdjustment)
          : money(shown({ ...existing, ...updateData }) - shown(existing));
      }
      if (partyId && Math.abs(adjDelta) > 0.001) {
        await recordBalanceAdjustment(tx, "purchase", {
          doc: existing,
          partyId,
          amount: adjDelta,
        });
      }

      const payments = await loadDocumentPayments(
        tx,
        "purchase",
        existing,
        existing.supplierId,
      );
      // `paymentAmount` without `paid` is one more payment on this bill
      const addPayment =
        purchaseData.paid === undefined && Number(paymentAmount || 0) > 0;
      const cash = addPayment
        ? money(cashOf(payments) + Number(paymentAmount))
        : resolveEditedCash({
            kind: "purchase",
            cashReceived,
            paid: purchaseData.paid,
            storedPaid: existing.paid,
            payments,
            documentCreatedAt: existing.createdAt,
            advanceClaim,
            storedAdvanceClaim,
            partyChanged,
          });
      if (billNo !== existing.invoiceNumber) {
        await renumberPayments(
          tx,
          "purchase",
          existing,
          payments,
          partyId,
          billNo,
        );
      }
      await moveBillMoney(
        tx,
        payments,
        existing.purchaseDate,
        updateData.purchaseDate,
      );

      const returns = await tx.purchaseReturn.findMany({
        where: { purchaseId: targetPurchaseId, deletedAt: null },
        select: { totalAmount: true },
      });
      const returned = returns.reduce(
        (s: number, r: any) => s + Number(r.totalAmount || 0),
        0,
      );

      // The ledger must already see the new total, status and supplier when payments are settled
      await tx.purchase.update({
        where: { id: targetPurchaseId },
        data: updateData,
      });
      const paid = await settleDocument(tx, "purchase", {
        doc: { ...existing, invoiceNumber: billNo },
        payments,
        partyId,
        partyChanged,
        billTotal: grandTotalNum - returned,
        posted: isNewStocked,
        cash,
        advance:
          partyChanged ||
          Math.abs(adjDelta) > 0.001 ||
          Math.abs(advanceClaim - storedAdvanceClaim) > 0.001
            ? advanceClaim
            : undefined,
        paymentMethod,
        paymentDate: addPayment
          ? undefined
          : moneyDate(updateData.purchaseDate ?? existing.purchaseDate),
        separatePayment: addPayment,
      });

      // due / paymentStatus always derived (audit SAL-03)
      const updated = await tx.purchase.update({
        where: { id: targetPurchaseId },
        data: { paid, ...derivePaymentState(grandTotalNum, paid, returned) },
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
      orderBy: { id: "desc" },
    });
    if (!existing) {
      throw new NotFoundException("Purchase not found");
    }

    return this.prisma.$transaction(async (tx) => {
      await lockParties(tx, "purchase", [existing.supplierId]);
      // Claim the row first so two concurrent deletes cannot both reverse stock
      const claimed = await tx.purchase.updateMany({
        where: { id: existing.id, deletedAt: null },
        data: { deletedAt: new Date() },
      });
      if (!claimed || claimed.count !== 1)
        throw new NotFoundException("Purchase not found");
      if (isStockedStatus(existing.status))
        await assertYearOpen(tx, existing.purchaseDate);
      await unlinkSourceDocument(tx, "purchaseOrder", existing.id);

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
              select: { returnNumber: true, returnDate: true },
            })
          : [];
        await assertYearOpen(tx, ...(returns || []).map((r) => r.returnDate));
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

      // Payments: soft-delete the payment(s) taken with this bill and its balance adjustment, and
      // take them off any older bill they also paid; un-link advances and payments recorded
      // elsewhere so the supplier keeps that credit. Never touch other parties' payments.
      const payments = await loadDocumentPayments(
        tx,
        "purchase",
        existing,
        existing.supplierId,
      );
      const ownIds = payments.own.map((x) => x.payment.id);
      const otherLinkIds = payments.others.map((l) => l.id);
      const adjustments: any[] = existing.supplierId
        ? (
            (await tx.payment.findMany({
              where: {
                referenceNumber: existing.invoiceNumber,
                supplierId: existing.supplierId,
                paymentMethod: "adjustment",
                deletedAt: null,
              },
            })) || []
          ).filter(await ownBillPayments(tx, "purchase", existing))
        : [];
      await releaseOtherDocuments(
        tx,
        "purchase",
        [...ownIds, ...adjustments.map((p) => p.id)],
        existing.id,
      );
      if (ownIds.length > 0) {
        await voidPayments(tx, { id: { in: ownIds } });
      }
      if (otherLinkIds.length > 0) {
        await tx.purchasePayment.deleteMany({
          where: { id: { in: otherLinkIds } },
        });
      }
      // balance-adjustment rows created for this bill
      if (adjustments.length > 0) {
        await assertYearOpen(tx, ...adjustments.map((p) => p.paymentDate));
        await tx.payment.updateMany({
          where: { id: { in: adjustments.map((p) => p.id) }, deletedAt: null },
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
        // The money set free pays the supplier's other open bills, like a new payment does
        for (const l of payments.others) {
          if (adjustments.some((p) => p.id === l.paymentId)) continue;
          await allocateToOpenDocuments(
            tx,
            "purchase",
            existing.supplierId,
            l.paymentId,
            linkAmount(l),
            existing.id,
          );
        }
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
