import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  ConflictException,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../../infrastructure/data-access/prisma/prisma.service";
import { CreateSaleDto } from "./dto/create-sale.dto";
import { UpdateSaleDto } from "./dto/update-sale.dto";
import { recalculateCustomerBalance } from "../customers/customers.service";
import {
  applyStockDelta,
  isStockedStatus,
  attachProductUnits,
  lineBaseQuantity,
  lockAndReload,
  normalizeStatus,
  requireWarehouseId,
  resolveLineUnit,
  round4,
  strictStockEnabled,
} from "../inventory/stock-ledger.helper";
import {
  derivePaymentState,
  validateDocumentTotals,
} from "../../common/money/document-totals";
import { applyAdvance, linkAmount } from "../payments/allocation.helper";
import { normalizePaymentMethod } from "../payments/payment-types";
import { voidPayments } from "../payments/payment-void.helper";

/** Permission required to change a customer's running balance from a sale (audit SAL-02). */
export const BALANCE_ADJUST_PERMISSION = "customers:adjust_balance";

/**
 * `undefined` user = internal call (no HTTP request) and is allowed.
 * An HTTP user needs the wildcard or the balance-adjust permission.
 */
export function canAdjustCustomerBalance(
  user?: { permissions?: string[] } | null,
): boolean {
  if (user === undefined) return true;
  const perms = user?.permissions || [];
  return perms.includes("*") || perms.includes(BALANCE_ADJUST_PERMISSION);
}

@Injectable()
export class SalesService {
  constructor(private prisma: PrismaService) {}

  async create(
    createSaleDto: CreateSaleDto,
    user?: { permissions?: string[] } | null,
  ) {
    const {
      items,
      paymentAmount,
      paymentMethod,
      balanceAdjustment,
      clientRequestId,
      ...saleData
    } = createSaleDto as any;

    if (!Array.isArray(items) || items.length === 0) {
      throw new BadRequestException("A sale must contain at least one item");
    }
    for (const it of items) {
      if (!(Number(it.quantity) > 0))
        throw new BadRequestException(
          "Item quantity must be greater than zero",
        );
      if (Number(it.unitPrice) < 0 || Number(it.total) < 0)
        throw new BadRequestException("Item price/total cannot be negative");
    }
    for (const k of [
      "grandTotal",
      "subTotal",
      "paid",
      "due",
      "paymentAmount",
    ]) {
      const v = k === "paymentAmount" ? paymentAmount : (saleData as any)[k];
      if (v !== undefined && v !== null && Number(v) < 0) {
        throw new BadRequestException(`${k} cannot be negative`);
      }
    }
    // Totals are recomputed on the server; mismatches are rejected (audit SAL-01)
    const shipping = validateDocumentTotals({ ...saleData, items }, "Sale");
    const status = normalizeStatus(saleData.status, "sale");

    // Idempotency: a retried request with the same clientRequestId returns the sale already created
    if (clientRequestId) {
      const already = await this.prisma.sale.findFirst({
        where: { clientRequestId, deletedAt: null },
      });
      if (already) {
        try {
          return await this.findOne(already.id);
        } catch (_) {
          return this.formatSale(already);
        }
      }
    }

    let created: any;
    try {
      created = await this.prisma.$transaction(async (tx) => {
        // 1. Resolve units: stock is held in the base unit (audit SAL-04)
        const resolvedItems: any[] = [];
        for (const item of items) {
          const prodId = BigInt(item.productId);
          const product: any = await tx.product.findUnique({
            where: { id: prodId },
            include: { productUnits: true },
          });
          if (!product || product.deletedAt)
            throw new NotFoundException(`Product ${item.productId} not found`);
          const unit = resolveLineUnit(product, item);
          const avgCost =
            product.averageCost !== null && product.averageCost !== undefined
              ? Number(product.averageCost)
              : null;
          resolvedItems.push({
            ...item,
            productId: prodId,
            productUnitId: unit.productUnitId,
            unitId: unit.unitId,
            unitType: unit.unitType,
            conversionRate: unit.conversionRate,
            baseQuantity: unit.baseQuantity,
            costAmount:
              avgCost !== null
                ? Number((unit.baseQuantity * avgCost).toFixed(2))
                : null,
            unit: (item as any).unit || (item as any).unitName || null,
          });
        }

        // 2. Foreign keys: an id that was sent must exist (audit SAL-05)
        const resolvedWarehouseId = await requireWarehouseId(
          tx,
          saleData.warehouseId,
        );

        let resolvedBranchId: number | null = null;
        if (saleData.branchId) {
          const br = await tx.branch.findUnique({
            where: { id: saleData.branchId },
          });
          if (!br)
            throw new BadRequestException(
              `Branch ${saleData.branchId} not found`,
            );
          resolvedBranchId = br.id;
        }

        let resolvedCustomerId: number | null = null;
        if (saleData.customerId) {
          const cust = await tx.customer.findUnique({
            where: { id: saleData.customerId },
          });
          if (!cust || (cust as any).deletedAt)
            throw new BadRequestException(
              `Customer ${saleData.customerId} not found`,
            );
          resolvedCustomerId = cust.id;
        }

        // Customer balance adjustment (audit SAL-02). Only an explicit `balanceAdjustment` changes
        // the customer's balance, and only for a user with the permission. Without one, the stored
        // previous due is set to the real balance so the ledger never "resets" to a stale figure.
        let adjDelta = 0;
        if (resolvedCustomerId && Boolean(saleData.showPreviousBalance)) {
          const currentCust: any = await (tx as any).customer.findUnique({
            where: { id: resolvedCustomerId },
            select: { outstandingBalance: true },
          });
          const priorBal = Number(currentCust?.outstandingBalance || 0);
          adjDelta =
            balanceAdjustment !== undefined && balanceAdjustment !== null
              ? Number(balanceAdjustment)
              : 0;

          if (Math.abs(adjDelta) > 0.001) {
            if (!canAdjustCustomerBalance(user)) {
              throw new ForbiddenException(
                `Changing a customer's previous balance requires the '${BALANCE_ADJUST_PERMISSION}' permission`,
              );
            }
          } else {
            const enteredPrev =
              Number(saleData.previousDue || 0) -
              Number(saleData.advancePayment || 0);
            if (Math.abs(enteredPrev - priorBal) > 0.001) {
              saleData.previousDue = Number(
                (priorBal + Number(saleData.advancePayment || 0)).toFixed(2),
              );
            }
          }
        }

        const grandTotalNum = Number(saleData.grandTotal || 0);
        const paidVal =
          saleData.paid !== undefined
            ? Number(saleData.paid)
            : Number(paymentAmount || 0);
        // due / paymentStatus are derived, never taken from the client (audit SAL-03)
        const { due: dueVal, paymentStatus: payStatus } = derivePaymentState(
          grandTotalNum,
          paidVal,
        );

        // 3. Create Sale
        const sale = await tx.sale.create({
          data: {
            invoiceNumber: saleData.invoiceNumber,
            clientRequestId: clientRequestId || null,
            saleDate: new Date(saleData.saleDate),
            status,
            subTotal: Number(saleData.subTotal || 0),
            taxTotal: Number(saleData.taxTotal || 0),
            discountTotal: Number(saleData.discountTotal || 0),
            shipping,
            grandTotal: grandTotalNum,
            paid: paidVal,
            due: dueVal,
            previousDue:
              saleData.previousDue !== undefined
                ? Number(saleData.previousDue)
                : 0,
            advancePayment:
              saleData.advancePayment !== undefined
                ? Number(saleData.advancePayment)
                : 0,
            showPreviousBalance: Boolean(saleData.showPreviousBalance),
            paymentStatus: payStatus,
            notes: saleData.notes || null,
            branchId: resolvedBranchId,
            warehouseId: resolvedWarehouseId,
            customerId: resolvedCustomerId,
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
                costAmount: item.costAmount,
              })),
            },
          },
          include: { items: true },
        });

        // 4. Stock moves only for posted statuses (Completed)
        if (resolvedWarehouseId && isStockedStatus(sale.status)) {
          for (const item of resolvedItems) {
            await applyStockDelta(tx, {
              productId: item.productId,
              warehouseId: resolvedWarehouseId,
              delta: -item.baseQuantity,
              strict: strictStockEnabled(),
            });
            await tx.stockTransaction.create({
              data: {
                productId: item.productId,
                warehouseId: resolvedWarehouseId,
                transactionType: "SALE",
                referenceId: `SALE-${sale.id}`,
                unitId: item.unitId,
                unitQuantity: -item.quantity,
                baseQuantity: -item.baseQuantity,
              },
            });
          }
          for (const item of resolvedItems) {
            await tx.product.update({
              where: { id: item.productId },
              data: { version: { increment: 1 }, updatedAt: new Date() },
            });
          }
        }

        // 5. Advance: link the customer's unallocated payments with an allocated amount; payments
        //    themselves are never split or edited (audit PAY-01)
        const advPaymentVal =
          saleData.advancePayment !== undefined
            ? Number(saleData.advancePayment)
            : 0;
        const isAdvanceApplied = Boolean(
          saleData.showPreviousBalance && advPaymentVal > 0,
        );
        let advUsed = isAdvanceApplied
          ? Math.min(advPaymentVal, grandTotalNum)
          : 0;
        if (resolvedCustomerId && advUsed > 0) {
          advUsed = await applyAdvance(
            tx,
            "sale",
            resolvedCustomerId,
            sale.id,
            advUsed,
          );
        } else {
          advUsed = 0;
        }

        // Fresh payment received with the sale (excluding the applied advance)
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
              referenceNumber: sale.invoiceNumber,
              type: "receive",
              customerId: resolvedCustomerId,
            },
          });
          await tx.salePayment.create({
            data: {
              saleId: sale.id,
              paymentId: payment.id,
              allocatedAmount: validPayAmount,
            },
          });
        }

        // 6. Record the (already authorised) customer balance adjustment
        if (
          resolvedCustomerId &&
          Boolean(saleData.showPreviousBalance) &&
          Math.abs(adjDelta) > 0.001
        ) {
          await tx.payment.create({
            data: {
              paymentDate: new Date(),
              amount: Math.abs(adjDelta),
              paymentMethod: "adjustment",
              referenceNumber: sale.invoiceNumber,
              type: adjDelta > 0 ? "pay" : "receive",
              notes: `Mutual balance adjustment (${adjDelta > 0 ? "+" : "-"}Rs ${Math.abs(adjDelta).toFixed(2)}) on ${sale.invoiceNumber}`,
              customerId: resolvedCustomerId,
            },
          });
        }

        if (resolvedCustomerId) {
          await recalculateCustomerBalance(tx, resolvedCustomerId);
        }

        return sale;
      });
    } catch (err: any) {
      if (err?.code === "P2002") {
        // Two identical requests raced: return the sale that won
        if (clientRequestId) {
          const winner = await this.prisma.sale.findFirst({
            where: { clientRequestId, deletedAt: null },
          });
          if (winner) return this.findOne(winner.id);
        }
        const target = String(err?.meta?.target ?? "");
        if (target.includes("invoiceNumber")) {
          throw new ConflictException(
            `Invoice number ${saleData.invoiceNumber} already exists`,
          );
        }
      }
      throw err;
    }

    try {
      return await this.findOne(created.id);
    } catch (_) {
      return this.formatSale(created);
    }
  }

  private readonly saleInclude = {
    customer: true,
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

  private formatSale(sale: any) {
    if (!sale) return sale;
    if (!sale.items || !Array.isArray(sale.items)) return sale;

    const formattedItems = sale.items.map((item: any) => {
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
      const baseRef = Number(prod.wholesalePrice || prod.retailPrice || 0);
      const subRef = cRate > 0 ? baseRef / cRate : baseRef;
      const uPrice = Number(item.unitPrice || 0);
      const isPriceCloserToSub = Boolean(
        cRate > 1 &&
        subUnitName &&
        baseRef > 0 &&
        Math.abs(uPrice - subRef) < Math.abs(uPrice - baseRef),
      );

      let effectiveUnit = item.unit || item.unitName || null;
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
      ...sale,
      customerName: sale.customer?.name ?? sale.customerName ?? undefined,
      customerPhone: sale.customer?.phone ?? sale.customerPhone ?? undefined,
      customerAddress:
        sale.customer?.address ?? sale.customerAddress ?? undefined,
      customerGstin:
        sale.customer?.taxNumber ??
        sale.customer?.taxId ??
        sale.customer?.gstin ??
        sale.customerGstin ??
        undefined,
      items: formattedItems,
    };
  }

  async findAll(query?: any) {
    const where: Prisma.SaleWhereInput = { deletedAt: null };

    if (query?.customerId) {
      where.customerId = Number(query.customerId);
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
        { customer: { name: { contains: q } } },
        { customer: { phone: { contains: q } } },
      ];
    }

    const hasPagination =
      query?.page !== undefined || query?.limit !== undefined;
    const page = Math.max(1, Number(query?.page || 1));
    const limit = Math.max(1, Number(query?.limit || 10));
    const skip = (page - 1) * limit;

    const [total, sales] = await Promise.all([
      hasPagination ? this.prisma.sale.count({ where }) : Promise.resolve(0),
      this.prisma.sale.findMany({
        where,
        include: this.saleInclude,
        orderBy: { id: "desc" },
        ...(hasPagination ? { skip, take: limit } : {}),
      }),
    ]);

    const mapped = sales.map((sale) => this.formatSale(sale));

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
    let saleId: bigint | null = null;
    try {
      if (typeof id === "bigint") {
        saleId = id;
      } else if (/^\d+$/.test(String(id).trim())) {
        saleId = BigInt(String(id).trim());
      }
    } catch (_) {}

    const idStr = String(id).trim();
    const item = await this.prisma.sale.findFirst({
      where: {
        deletedAt: null,
        OR: [
          ...(saleId !== null ? [{ id: saleId }] : []),
          { invoiceNumber: idStr },
        ],
      },
      include: this.saleInclude,
    });
    if (!item) {
      throw new NotFoundException("Sale not found");
    }
    return this.formatSale(item);
  }

  async update(
    id: any,
    updateSaleDto: UpdateSaleDto,
    user?: { permissions?: string[] } | null,
  ) {
    if (!canAdjustCustomerBalance(user)) {
      // previousDue / advancePayment / showPreviousBalance feed the customer ledger; without the
      // permission they keep their stored values (audit SAL-02).
      updateSaleDto = { ...updateSaleDto } as UpdateSaleDto;
      delete (updateSaleDto as any).previousDue;
      delete (updateSaleDto as any).advancePayment;
      delete (updateSaleDto as any).showPreviousBalance;
    }

    let saleId: bigint | null = null;
    try {
      if (typeof id === "bigint") {
        saleId = id;
      } else if (/^\d+$/.test(String(id).trim())) {
        saleId = BigInt(String(id).trim());
      }
    } catch (_) {}

    const idStr = String(id).trim();
    const invNum = updateSaleDto.invoiceNumber
      ? String(updateSaleDto.invoiceNumber).trim()
      : null;
    const existing: any = await this.prisma.sale.findFirst({
      where: {
        deletedAt: null,
        OR: [
          ...(saleId !== null ? [{ id: saleId }] : []),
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
      throw new NotFoundException("Sale not found");
    }
    const targetSaleId = existing.id;

    const { items, paymentAmount, paymentMethod, ...saleData } =
      updateSaleDto as any;
    const hasItems = Array.isArray(items);

    // Same validation as create (audit SAL-07)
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
      const v = k === "paymentAmount" ? paymentAmount : saleData[k];
      if (v !== undefined && v !== null && Number(v) < 0)
        throw new BadRequestException(`${k} cannot be negative`);
    }
    if (saleData.status !== undefined)
      saleData.status = normalizeStatus(saleData.status, "sale");
    if (hasItems && items.length === 0)
      throw new BadRequestException("A sale must contain at least one item");

    const totalsTouched = [
      "subTotal",
      "taxTotal",
      "discountTotal",
      "grandTotal",
      "shipping",
    ].some((k) => saleData[k] !== undefined);
    let shipping: number | undefined;
    if (hasItems || totalsTouched) {
      const header = {
        subTotal: saleData.subTotal ?? existing.subTotal,
        taxTotal: saleData.taxTotal ?? existing.taxTotal,
        discountTotal: saleData.discountTotal ?? existing.discountTotal,
        grandTotal: saleData.grandTotal ?? existing.grandTotal,
        shipping:
          saleData.shipping ??
          (saleData.grandTotal === undefined ? existing.shipping : undefined),
      };
      const checkItems = hasItems
        ? items
        : existing.items.map((i: any) => ({ ...i }));
      shipping = validateDocumentTotals(
        { ...header, items: checkItems },
        "Sale",
      );
    }

    // Items or warehouse cannot change once goods were returned against this sale (audit SAL-07)
    const activeReturns = await this.prisma.saleReturn.count({
      where: { saleId: targetSaleId, deletedAt: null },
    });
    const warehouseChanging =
      saleData.warehouseId !== undefined &&
      saleData.warehouseId !== null &&
      Number(saleData.warehouseId) !== existing.warehouseId;
    if (activeReturns > 0 && (hasItems || warehouseChanging)) {
      throw new ConflictException(
        "This sale has returns. Its items and warehouse can no longer be edited; record a return instead.",
      );
    }

    return this.prisma.$transaction(async (tx) => {
      // Two updates of the same sale at once (the app's direct request and its sync retry) both
      // read the old status before either committed, so both took stock. Lock the row and read
      // the stored sale again: the second update then sees the first one's result.
      const existing: any = await lockAndReload(tx, "Sale", targetSaleId, () =>
        tx.sale.findFirst({
          where: { id: targetSaleId, deletedAt: null },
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
      if (!existing) throw new NotFoundException("Sale not found");

      const resolvedWarehouseId: number | null =
        saleData.warehouseId !== undefined && saleData.warehouseId !== null
          ? await requireWarehouseId(tx, saleData.warehouseId)
          : (existing.warehouseId ?? (await requireWarehouseId(tx, null)));
      const oldWarehouseId: number | null =
        existing.warehouseId || resolvedWarehouseId;
      const isOldStocked = isStockedStatus(existing.status);
      const isNewStocked = isStockedStatus(saleData.status || existing.status);

      const moveLine = async (
        productId: bigint,
        warehouseId: number,
        delta: number,
        type: string,
        unitId: number | null,
        unitQty: number,
        strict = false,
      ) => {
        await applyStockDelta(tx, { productId, warehouseId, delta, strict });
        await tx.stockTransaction.create({
          data: {
            productId,
            warehouseId,
            transactionType: type,
            referenceId: `SALE-${existing.id}`,
            unitId,
            unitQuantity: unitQty,
            baseQuantity: delta,
          },
        });
      };

      if (hasItems) {
        const resolvedItems: any[] = [];
        for (const item of items) {
          const prodId = BigInt(item.productId);
          const product: any = await tx.product.findUnique({
            where: { id: prodId },
            include: { productUnits: true },
          });
          if (!product || product.deletedAt)
            throw new NotFoundException(`Product ${item.productId} not found`);
          const unit = resolveLineUnit(product, item);
          const avgCost =
            product.averageCost !== null && product.averageCost !== undefined
              ? Number(product.averageCost)
              : null;
          resolvedItems.push({
            ...item,
            productId: prodId,
            productUnitId: unit.productUnitId,
            unitId: unit.unitId,
            unitType: unit.unitType,
            conversionRate: unit.conversionRate,
            baseQuantity: unit.baseQuantity,
            costAmount:
              avgCost !== null
                ? Number((unit.baseQuantity * avgCost).toFixed(2))
                : null,
            unit: (item as any).unit || (item as any).unitName || null,
          });
        }

        // 1. Put back exactly what the old lines took out
        if (isOldStocked && oldWarehouseId) {
          for (const oldItem of existing.items) {
            const oldBaseQty = lineBaseQuantity(oldItem);
            await moveLine(
              oldItem.productId,
              oldWarehouseId,
              round4(oldBaseQty),
              "SALE_UPDATE_REVERSAL",
              oldItem.productUnit?.unitId ?? null,
              Number(oldItem.quantity),
            );
          }
        }

        // 2. Take out the new lines
        if (isNewStocked && resolvedWarehouseId) {
          for (const newItem of resolvedItems) {
            await moveLine(
              newItem.productId,
              resolvedWarehouseId,
              -newItem.baseQuantity,
              "SALE_UPDATE",
              newItem.unitId,
              -Number(newItem.quantity),
              strictStockEnabled(),
            );
          }
        }

        const affectedProductIds = new Set<bigint>();
        existing.items.forEach((i: any) => affectedProductIds.add(i.productId));
        resolvedItems.forEach((i) => affectedProductIds.add(i.productId));
        for (const pId of affectedProductIds) {
          await tx.product.update({
            where: { id: pId },
            data: { version: { increment: 1 }, updatedAt: new Date() },
          });
        }

        await tx.saleItem.deleteMany({ where: { saleId: targetSaleId } });
        await tx.saleItem.createMany({
          data: resolvedItems.map((item) => ({
            saleId: targetSaleId,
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
            costAmount: item.costAmount,
          })),
        });
      } else if (isOldStocked !== isNewStocked) {
        // Status change only: stock moves when the sale enters / leaves a posted status
        for (const oldItem of existing.items) {
          const baseQty = round4(lineBaseQuantity(oldItem));
          if (isNewStocked && resolvedWarehouseId) {
            await moveLine(
              oldItem.productId,
              resolvedWarehouseId,
              -baseQty,
              "SALE_STATUS_STOCK_OUT",
              oldItem.productUnit?.unitId ?? null,
              -Number(oldItem.quantity),
              strictStockEnabled(),
            );
          } else if (!isNewStocked && oldWarehouseId) {
            await moveLine(
              oldItem.productId,
              oldWarehouseId,
              baseQty,
              "SALE_STATUS_STOCK_IN",
              oldItem.productUnit?.unitId ?? null,
              Number(oldItem.quantity),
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
        // Warehouse change on a posted sale: move the sold stock to the new warehouse (audit SAL-07)
        for (const oldItem of existing.items) {
          const baseQty = round4(lineBaseQuantity(oldItem));
          await moveLine(
            oldItem.productId,
            oldWarehouseId,
            baseQty,
            "SALE_WAREHOUSE_MOVE_IN",
            oldItem.productUnit?.unitId ?? null,
            Number(oldItem.quantity),
          );
          await moveLine(
            oldItem.productId,
            resolvedWarehouseId,
            -baseQty,
            "SALE_WAREHOUSE_MOVE_OUT",
            oldItem.productUnit?.unitId ?? null,
            -Number(oldItem.quantity),
            strictStockEnabled(),
          );
        }
      }

      // Header fields
      const updateData: any = {};
      if (saleData.subTotal !== undefined)
        updateData.subTotal = Number(saleData.subTotal);
      if (saleData.taxTotal !== undefined)
        updateData.taxTotal = Number(saleData.taxTotal);
      if (saleData.discountTotal !== undefined)
        updateData.discountTotal = Number(saleData.discountTotal);
      if (saleData.grandTotal !== undefined)
        updateData.grandTotal = Number(saleData.grandTotal);
      if (shipping !== undefined) updateData.shipping = shipping;
      if (saleData.paid !== undefined) updateData.paid = Number(saleData.paid);
      if (saleData.status !== undefined) updateData.status = saleData.status;
      if (saleData.notes !== undefined) updateData.notes = saleData.notes;
      if (saleData.previousDue !== undefined)
        updateData.previousDue = Number(saleData.previousDue);
      if (saleData.advancePayment !== undefined)
        updateData.advancePayment = Number(saleData.advancePayment);
      if (saleData.showPreviousBalance !== undefined)
        updateData.showPreviousBalance = Boolean(saleData.showPreviousBalance);
      if (saleData.warehouseId !== undefined)
        updateData.warehouseId = resolvedWarehouseId;
      if (saleData.branchId !== undefined) {
        let bId: number | null = null;
        if (saleData.branchId) {
          const br = await tx.branch.findUnique({
            where: { id: Number(saleData.branchId) },
          });
          if (!br)
            throw new BadRequestException(
              `Branch ${saleData.branchId} not found`,
            );
          bId = br.id;
        }
        updateData.branchId = bId;
      }
      if (saleData.customerId !== undefined) {
        let cId: number | null = null;
        if (saleData.customerId) {
          const cust = await tx.customer.findUnique({
            where: { id: Number(saleData.customerId) },
          });
          if (!cust || (cust as any).deletedAt)
            throw new BadRequestException(
              `Customer ${saleData.customerId} not found`,
            );
          cId = cust.id;
        }
        updateData.customerId = cId;
      }
      if (saleData.saleDate !== undefined)
        updateData.saleDate = new Date(saleData.saleDate);

      // Payment records follow the paid amount. Payments linked from elsewhere (customer advances,
      // receipts from the Payments screen) are never edited here.
      const targetPaid =
        saleData.paid !== undefined
          ? Number(saleData.paid)
          : paymentAmount !== undefined
            ? Number(paymentAmount)
            : undefined;

      if (targetPaid !== undefined) {
        // paymentAmount alone is the same absolute target as paid; the sale must record it too
        updateData.paid = targetPaid;
        const allSalePayments = await tx.salePayment.findMany({
          where: { saleId: targetSaleId, deletedAt: null },
          include: { payment: true },
        });
        const isOwn = (sp: any) =>
          !sp.payment || sp.payment.referenceNumber === existing.invoiceNumber;
        const ownSalePayments = allSalePayments.filter(isOwn);
        const otherLinked = allSalePayments.filter((sp: any) => !isOwn(sp));
        const otherApplied = otherLinked.reduce(
          (sum: number, sp: any) => sum + linkAmount(sp),
          0,
        );
        // Those payments are not edited here, so paid cannot drop below them: the sale would
        // show a larger due than the customer ledger.
        if (targetPaid + 0.005 < otherApplied) {
          throw new BadRequestException(
            `Paid ${targetPaid.toFixed(2)} is less than the ${otherApplied.toFixed(2)} already received for this sale through other payments (advance / Payments screen). Edit or delete those payments instead.`,
          );
        }
        const freshTarget = Math.max(
          0,
          Number((targetPaid - otherApplied).toFixed(2)),
        );
        const customerForPayment =
          saleData.customerId !== undefined
            ? updateData.customerId
            : existing.customerId;

        const softDeleteOwn = async (sp: any) => {
          await tx.salePayment.delete({ where: { id: sp.id } });
          if (sp.paymentId) {
            await tx.payment
              .update({
                where: { id: sp.paymentId },
                data: { deletedAt: new Date() },
              })
              .catch(() => {});
          }
        };

        if (freshTarget <= 0) {
          for (const sp of ownSalePayments) await softDeleteOwn(sp);
        } else if (ownSalePayments.length > 0) {
          const primarySp = ownSalePayments[0];
          if (primarySp.paymentId) {
            await tx.payment.update({
              where: { id: primarySp.paymentId },
              data: {
                amount: freshTarget,
                paymentMethod: paymentMethod
                  ? normalizePaymentMethod(paymentMethod)
                  : primarySp.payment?.paymentMethod || "CASH",
                customerId: customerForPayment,
                updatedAt: new Date(),
              },
            });
            await tx.salePayment.update({
              where: { id: primarySp.id },
              data: { allocatedAmount: freshTarget },
            });
          }
          for (let i = 1; i < ownSalePayments.length; i++)
            await softDeleteOwn(ownSalePayments[i]);
        } else {
          const newPayment = await tx.payment.create({
            data: {
              paymentDate: new Date(),
              amount: freshTarget,
              paymentMethod: normalizePaymentMethod(paymentMethod),
              referenceNumber: existing.invoiceNumber,
              type: "receive",
              customerId: customerForPayment,
            },
          });
          await tx.salePayment.create({
            data: {
              saleId: targetSaleId,
              paymentId: newPayment.id,
              allocatedAmount: freshTarget,
            },
          });
        }
      }

      // due / paymentStatus are always derived (audit SAL-03)
      const returns = await tx.saleReturn.findMany({
        where: { saleId: targetSaleId, deletedAt: null },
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

      const updated = await tx.sale.update({
        where: { id: targetSaleId },
        data: updateData,
        include: this.saleInclude,
      });

      if (existing.customerId) {
        await recalculateCustomerBalance(tx, existing.customerId);
      }
      if (
        updateData.customerId &&
        updateData.customerId !== existing.customerId
      ) {
        await recalculateCustomerBalance(tx, updateData.customerId);
      }

      return this.formatSale(updated);
    });
  }

  async remove(id: any) {
    let saleId: bigint | null = null;
    try {
      if (typeof id === "bigint") {
        saleId = id;
      } else if (/^\d+$/.test(String(id).trim())) {
        saleId = BigInt(String(id).trim());
      }
    } catch (_) {}

    const idStr = String(id).trim();
    const existing = await this.prisma.sale.findFirst({
      where:
        saleId !== null
          ? { id: saleId, deletedAt: null }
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
      throw new NotFoundException("Sale not found");
    }

    return this.prisma.$transaction(async (tx) => {
      // Claim the row first so two concurrent deletes cannot both reverse stock
      const claimed = await tx.sale.updateMany({
        where: { id: existing.id, deletedAt: null },
        data: { deletedAt: new Date() },
      });
      if (!claimed || claimed.count !== 1)
        throw new NotFoundException("Sale not found");

      // 1. Restore stock only if this sale moved it, minus what returns already put back
      let targetWarehouseId = existing.warehouseId;
      if (!targetWarehouseId) {
        targetWarehouseId = await requireWarehouseId(tx, null);
      }

      const existingItems: any[] = (existing as any).items || [];
      if (
        isStockedStatus(existing.status) &&
        targetWarehouseId &&
        existingItems.length > 0
      ) {
        const returnedByProduct = new Map<string, number>();
        if (tx.saleReturnItem?.findMany) {
          const returnedItems = await attachProductUnits(
            tx,
            await tx.saleReturnItem.findMany({
              where: {
                saleReturn: { saleId: existing.id, deletedAt: null },
                deletedAt: null,
              },
            }),
          );
          for (const r of returnedItems as any[]) {
            const k = r.productId.toString();
            returnedByProduct.set(
              k,
              (returnedByProduct.get(k) || 0) + lineBaseQuantity(r),
            );
          }
        }

        for (const item of existingItems) {
          const soldBase = lineBaseQuantity(item);
          const k = item.productId.toString();
          const alreadyBack = Math.min(soldBase, returnedByProduct.get(k) || 0);
          returnedByProduct.set(
            k,
            (returnedByProduct.get(k) || 0) - alreadyBack,
          );
          const baseQty = round4(soldBase - alreadyBack);

          if (baseQty > 0) {
            await applyStockDelta(tx, {
              productId: item.productId,
              warehouseId: targetWarehouseId,
              delta: baseQty,
            });
            await tx.stockTransaction.create({
              data: {
                productId: item.productId,
                warehouseId: targetWarehouseId,
                transactionType: "SALE_CANCELLED",
                referenceId: `SALE-${existing.id}`,
                unitId: item.productUnit?.unitId ?? null,
                unitQuantity: Number(item.quantity),
                baseQuantity: baseQty,
              },
            });
          }
        }
      }

      // 2. Soft-delete items, and the returns recorded against this sale together with the cash
      //    refunds paid for them (otherwise a refund would stay in the customer ledger on its own)
      if (tx.saleItem?.updateMany) {
        await tx.saleItem.updateMany({
          where: { saleId: existing.id },
          data: { deletedAt: new Date() },
        });
      }
      if (tx.saleReturn?.findMany) {
        const returns: any[] = await tx.saleReturn.findMany({
          where: { saleId: existing.id, deletedAt: null },
          select: { id: true, returnNumber: true },
        });
        if (returns.length > 0) {
          const returnIds = returns.map((r) => r.id);
          await tx.saleReturn.updateMany({
            where: { id: { in: returnIds } },
            data: { deletedAt: new Date() },
          });
          await tx.saleReturnItem.updateMany({
            where: { saleReturnId: { in: returnIds } },
            data: { deletedAt: new Date() },
          });
          const numbers = returns.map((r) => r.returnNumber).filter(Boolean);
          if (numbers.length > 0) {
            await voidPayments(tx, {
              referenceNumber: { in: numbers },
              customerId: existing.customerId ?? null,
              type: "pay",
            });
          }
        }
      }

      // 3. Payments: soft-delete the receipt(s) taken with this sale; RELEASE (un-link) payments
      //    linked from elsewhere so the customer keeps that credit.
      if (tx.salePayment?.findMany) {
        const salePayments: any[] = await tx.salePayment.findMany({
          where: { saleId: existing.id, deletedAt: null },
          include: { payment: true },
        });
        const isOwn = (sp: any) =>
          !sp.payment || sp.payment.referenceNumber === existing.invoiceNumber;
        const ownIds = salePayments.filter(isOwn).map((sp) => sp.paymentId);
        const otherLinkIds = salePayments
          .filter((sp) => !isOwn(sp))
          .map((sp) => sp.id);

        if (ownIds.length > 0) {
          await voidPayments(tx, { id: { in: ownIds } });
        }
        if (otherLinkIds.length > 0 && tx.salePayment?.deleteMany) {
          await tx.salePayment.deleteMany({
            where: { id: { in: otherLinkIds } },
          });
        }
      }
      if (existing.invoiceNumber && tx.payment?.updateMany) {
        await tx.payment.updateMany({
          where: {
            referenceNumber: existing.invoiceNumber,
            customerId: existing.customerId ?? null,
            paymentMethod: "adjustment",
            deletedAt: null,
          },
          data: { deletedAt: new Date() },
        });
      }
      if (tx.salePayment?.updateMany) {
        await tx.salePayment.updateMany({
          where: { saleId: existing.id },
          data: { deletedAt: new Date() },
        });
      }

      if (existing.customerId) {
        await recalculateCustomerBalance(tx, existing.customerId);
      }

      return {
        success: true,
        message: "Sale deleted successfully",
        id: existing.id.toString(),
        invoiceNumber: existing.invoiceNumber,
      };
    });
  }
}
