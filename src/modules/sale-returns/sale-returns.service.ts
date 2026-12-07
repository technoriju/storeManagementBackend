import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from "@nestjs/common";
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
import { normalizePaymentMethod } from "../payments/payment-types";

@Injectable()
export class SaleReturnsService {
  constructor(private prisma: PrismaService) {}

  /** Recalculate due / paymentStatus of the parent sale from the active returns. */
  private async refreshSaleDue(tx: any, saleId: bigint) {
    const sale = await tx.sale.findUnique({ where: { id: saleId } });
    if (!sale) return;
    const allReturns = await tx.saleReturn.findMany({
      where: { saleId, deletedAt: null },
      select: { totalAmount: true },
    });
    const totalReturned = allReturns.reduce(
      (sum: number, r: any) => sum + Number(r.totalAmount || 0),
      0,
    );
    const state = derivePaymentState(
      Number(sale.grandTotal || 0),
      Number(sale.paid || 0),
      totalReturned,
    );
    await tx.sale.update({ where: { id: saleId }, data: state });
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
            try {
              await tx.product.update({
                where: { id: item.productId },
                data: { version: { increment: 1 }, updatedAt: new Date() },
              });
            } catch (_) {}
          }

          // Cash handed back to the customer is recorded, so the cash book matches (audit RET-04)
          if (refund > 0) {
            await tx.payment.create({
              data: {
                paymentDate: new Date(),
                amount: refund,
                paymentMethod: normalizePaymentMethod(refundMethod),
                referenceNumber: returnNumber,
                type: "pay",
                notes: `Refund for sale return ${returnNumber}`,
                customerId: sale.customerId,
              },
            });
          }

          await this.refreshSaleDue(tx, saleIdBigInt);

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
      // Claim the row first so two concurrent deletes cannot both reverse stock (audit RET-05)
      const claimed = await tx.saleReturn.updateMany({
        where: { id, deletedAt: null },
        data: { deletedAt: new Date() },
      });
      if (!claimed || claimed.count !== 1)
        throw new NotFoundException("Sale return not found");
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
          try {
            await tx.product.update({
              where: { id: retItem.productId },
              data: { version: { increment: 1 }, updatedAt: new Date() },
            });
          } catch (_) {}
        }
      }

      // Refund recorded for this return goes with it
      if (item.returnNumber && tx.payment?.updateMany) {
        await tx.payment.updateMany({
          where: {
            referenceNumber: item.returnNumber,
            customerId: item.sale?.customerId ?? null,
            type: "pay",
            deletedAt: null,
          },
          data: { deletedAt: new Date() },
        });
      }

      await this.refreshSaleDue(tx, item.saleId);

      if (item.sale?.customerId) {
        await recalculateCustomerBalance(tx, item.sale.customerId);
      }
      return { ...item, deletedAt: new Date() };
    });
  }
}
