import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
} from "@nestjs/common";
import { assertYearOpen } from "../../common/financial-year";
import { PrismaService } from "../../infrastructure/data-access/prisma/prisma.service";
import { CreateSaleReturnDto } from "./dto/create-sale-return.dto";
import { recalculateCustomerBalance } from "../customers/customers.service";
import {
  applyStockDelta,
  attachProductUnits,
  isCancelledStatus,
  isStockedStatus,
  lineBaseQuantity,
  resolveWarehouseId,
  round4,
  strictStockEnabled,
} from "../inventory/stock-ledger.helper";
import {
  generateReturnNumber,
  resolveReturnLines,
} from "../inventory/returns.helper";
import { derivePaymentState } from "../../common/money/document-totals";
import { lockParties } from "../payments/allocation.helper";
import {
  loadDocumentPayments,
  moneyDate,
  payFromFreeCredit,
  settleDocument,
} from "../payments/settlement.helper";
import {
  accountForMethod,
  moveAccount,
} from "../payments/payment-account.helper";
import { normalizePaymentMethod } from "../payments/payment-types";
import { voidPayments } from "../payments/payment-void.helper";

@Injectable()
export class SaleReturnsService {
  constructor(private prisma: PrismaService) {}

  /**
   * Bring paid / due of the parent sale in line with its active returns. Money the bill no longer
   * needs becomes the customer's credit (or pays an older bill), except what was refunded in cash.
   */
  private async refreshSaleDue(tx: any, saleId: bigint, refunded = 0) {
    const sale = await tx.sale.findUnique({ where: { id: saleId } });
    if (!sale) return;
    const allReturns = await tx.saleReturn.findMany({
      where: { saleId, deletedAt: null },
      select: { totalAmount: true },
    });
    const returned = allReturns.reduce(
      (sum: number, r: any) => sum + Number(r.totalAmount || 0),
      0,
    );
    const grandTotal = Number(sale.grandTotal || 0);
    const paid = await settleDocument(tx, "sale", {
      doc: sale,
      payments: await loadDocumentPayments(tx, "sale", sale, sale.customerId),
      partyId: sale.customerId ?? null,
      billTotal: grandTotal - returned,
      posted: isStockedStatus(sale.status),
      refunded,
    });
    await tx.sale.update({
      where: { id: saleId },
      data: { paid, ...derivePaymentState(grandTotal, paid, returned) },
    });
  }

  async create(createDto: CreateSaleReturnDto) {
    const {
      items,
      saleId,
      clientRequestId,
      refundAmount,
      refundMethod,
      ...returnData
    } = createDto as any;
    const saleIdBigInt = BigInt(saleId);

    // Idempotency (audit MOB-06)
    if (clientRequestId) {
      const already = await this.prisma.saleReturn.findFirst({
        where: { clientRequestId, deletedAt: null },
      });
      if (already) return this.findOne(already.id);
    }

    const sale = await this.prisma.sale.findFirst({
      where: { id: saleIdBigInt, deletedAt: null },
    });
    if (!sale) {
      throw new NotFoundException(`Sale with id ${saleId} not found`);
    }
    if (isCancelledStatus(sale.status)) {
      throw new BadRequestException(
        "Cannot create a return for a cancelled sale",
      );
    }
    // A Pending/Ordered sale never took stock out, so nothing can come back (audit RET-02)
    if (!isStockedStatus(sale.status)) {
      throw new BadRequestException(
        `Cannot return goods from a sale in status '${sale.status}'`,
      );
    }
    if (!items || items.length === 0) {
      throw new BadRequestException("A return must contain at least one item");
    }
    const totalAmount = Number(returnData.totalAmount || 0);
    const refund =
      refundAmount !== undefined && refundAmount !== null
        ? Number(refundAmount)
        : 0;
    if (refund < 0 || refund > totalAmount + 0.005) {
      throw new BadRequestException(
        "refundAmount must be between 0 and the return total",
      );
    }

    const returnNumber = returnData.returnNumber || generateReturnNumber("SRT");

    try {
      return await this.prisma.$transaction(
        async (tx) => {
          await lockParties(tx, "sale", [sale.customerId]);
          await assertYearOpen(tx, returnData.returnDate);
          const originalSaleItems = await tx.saleItem.findMany({
            where: { saleId: saleIdBigInt, deletedAt: null },
            include: { productUnit: true },
          });
          const previousReturnItems = await attachProductUnits(
            tx,
            await tx.saleReturnItem.findMany({
              where: {
                saleReturn: { saleId: saleIdBigInt, deletedAt: null },
                deletedAt: null,
              },
            }),
          );

          const resolvedItems = await resolveReturnLines(tx, {
            label: "sale",
            originalLines: originalSaleItems,
            previousReturnLines: previousReturnItems,
            items,
            totalAmount,
            bill: sale,
          });

          const saleReturn = await tx.saleReturn.create({
            data: {
              ...returnData,
              clientRequestId: clientRequestId || null,
              saleId: saleIdBigInt,
              returnNumber,
              returnDate: new Date(returnData.returnDate),
              status: returnData.status || "Received",
              items: {
                create: resolvedItems.map((item) => ({
                  productId: item.productId,
                  productUnitId: item.productUnitId,
                  quantity: item.quantity,
                  unitPrice: item.unitPrice,
                  taxAmount: item.taxAmount || 0,
                  discount: item.discount || 0,
                  total: item.total,
                  baseQuantity: item.baseQuantity,
                })),
              },
            },
            include: { items: { include: { product: true } }, sale: true },
          });

          // Restock into the warehouse the goods were sold from
          const targetWarehouseId = await resolveWarehouseId(
            tx,
            sale.warehouseId,
          );
          if (!targetWarehouseId) {
            throw new BadRequestException(
              "No warehouse is configured to receive the returned stock",
            );
          }
          for (const item of resolvedItems) {
            await applyStockDelta(tx, {
              productId: item.productId,
              warehouseId: targetWarehouseId,
              delta: item.baseQuantity,
            });
            await tx.stockTransaction.create({
              data: {
                productId: item.productId,
                warehouseId: targetWarehouseId,
                transactionType: "SALE_RETURN",
                referenceId: `SALE-RETURN-${saleReturn.id}`,
                unitId: item.unitId,
                unitQuantity: item.quantity,
                baseQuantity: item.baseQuantity,
              },
            });
            await tx.product.update({
              where: { id: item.productId },
              data: { version: { increment: 1 }, updatedAt: new Date() },
            });
          }

          // Cash handed back to the customer is recorded, so the cash book matches (audit RET-04)
          if (refund > 0) {
            const bankAccountId = await accountForMethod(tx, refundMethod);
            await moveAccount(tx, bankAccountId, -refund);
            await tx.payment.create({
              data: {
                bankAccountId,
                paymentDate: moneyDate(returnData.returnDate),
                amount: refund,
                paymentMethod: normalizePaymentMethod(refundMethod),
                referenceNumber: returnNumber,
                type: "pay",
                notes: `Refund for sale return ${returnNumber}`,
                customerId: sale.customerId,
              },
            });
          }

          await this.refreshSaleDue(tx, saleIdBigInt, refund);

          if (sale.customerId) {
            await recalculateCustomerBalance(tx, sale.customerId);
          }

          return saleReturn;
        },
        { maxWait: 10000, timeout: 30000 },
      );
    } catch (err: any) {
      if (clientRequestId && err?.code === "P2002") {
        const winner = await this.prisma.saleReturn.findFirst({
          where: { clientRequestId, deletedAt: null },
        });
        if (winner) return this.findOne(winner.id);
        if (String(err?.meta?.target ?? "").includes("returnNumber")) {
          throw new ConflictException(
            `Return number ${returnNumber} already exists`,
          );
        }
      }
      throw err;
    }
  }

  async findAll() {
    return this.prisma.saleReturn.findMany({
      where: { deletedAt: null },
      include: {
        sale: { include: { customer: true } },
        items: { include: { product: true } },
      },
      orderBy: { id: "desc" },
    });
  }

  async findOne(id: bigint) {
    const item = await this.prisma.saleReturn.findFirst({
      where: { id, deletedAt: null },
      include: {
        sale: { include: { customer: true } },
        items: { include: { product: true } },
      },
    });
    if (!item) {
      throw new NotFoundException("Sale return not found");
    }
    return item;
  }

  async remove(id: bigint) {
    const item = await this.findOne(id);
    return this.prisma.$transaction(async (tx) => {
      await lockParties(tx, "sale", [item.sale?.customerId]);
      // Claim the row first so two concurrent deletes cannot both reverse stock (audit RET-05)
      const claimed = await tx.saleReturn.updateMany({
        where: { id, deletedAt: null },
        data: { deletedAt: new Date() },
      });
      if (!claimed || claimed.count !== 1)
        throw new NotFoundException("Sale return not found");
      await assertYearOpen(tx, item.returnDate);
      await tx.saleReturnItem.updateMany({
        where: { saleReturnId: id },
        data: { deletedAt: new Date() },
      });

      // Take the previously restocked quantity back out of the warehouse
      const targetWarehouseId = await resolveWarehouseId(
        tx,
        item.sale?.warehouseId,
      );
      if (targetWarehouseId && item.items && item.items.length > 0) {
        const retItems = await attachProductUnits(tx, item.items as any[]);
        for (const retItem of retItems as any[]) {
          const baseQty = round4(lineBaseQuantity(retItem));
          await applyStockDelta(tx, {
            productId: retItem.productId,
            warehouseId: targetWarehouseId,
            delta: -baseQty,
            strict: strictStockEnabled(),
          });
          await tx.stockTransaction.create({
            data: {
              productId: retItem.productId,
              warehouseId: targetWarehouseId,
              transactionType: "SALE_RETURN_CANCELLED",
              referenceId: `SALE-RETURN-${id}`,
              unitId:
                retItem.productUnit?.unitId ??
                retItem.product?.baseUnitId ??
                null,
              unitQuantity: -Number(retItem.quantity),
              baseQuantity: -baseQty,
            },
          });
          await tx.product.update({
            where: { id: retItem.productId },
            data: { version: { increment: 1 }, updatedAt: new Date() },
          });
        }
      }

      // Refund recorded for this return goes with it
      if (item.returnNumber) {
        await voidPayments(tx, {
          referenceNumber: item.returnNumber,
          customerId: item.sale?.customerId ?? null,
          type: "pay",
        });
      }

      await this.refreshSaleDue(tx, item.saleId);
      // The bill is owed in full again: credit the return had given is used on it first
      if (item.sale?.customerId) {
        await payFromFreeCredit(
          tx,
          "sale",
          item.sale.customerId,
          item.saleId,
          Number(item.totalAmount || 0),
        );
      }

      if (item.sale?.customerId) {
        await recalculateCustomerBalance(tx, item.sale.customerId);
      }
      return { ...item, deletedAt: new Date() };
    });
  }
}
