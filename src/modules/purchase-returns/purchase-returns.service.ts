import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
} from "@nestjs/common";
import { assertYearOpen } from "../../common/financial-year";
import { PrismaService } from "../../infrastructure/data-access/prisma/prisma.service";
import { CreatePurchaseReturnDto } from "./dto/create-purchase-return.dto";
import { recalculateSupplierBalance } from "../suppliers/suppliers.service";
import {
  applyStockDelta,
  attachProductUnits,
  isCancelledStatus,
  isStockedStatus,
  lineBaseQuantity,
  resolveWarehouseId,
  reverseAverageCost,
  round4,
  strictStockEnabled,
  updateAverageCost,
} from "../inventory/stock-ledger.helper";
import {
  generateReturnNumber,
  resolveReturnLines,
} from "../inventory/returns.helper";
import { derivePaymentState } from "../../common/money/document-totals";
import { lockParties } from "../payments/allocation.helper";
import {
  loadDocumentPayments,
  payFromFreeCredit,
  settleDocument,
} from "../payments/settlement.helper";
import {
  accountForMethod,
  moveAccount,
} from "../payments/payment-account.helper";
import { normalizePaymentMethod } from "../payments/payment-types";
import { voidPayments } from "../payments/payment-void.helper";

/**
 * Net cost per stock unit of each product on the original purchase:
 * sum(total - tax) / sum(base qty). The same value receiveLine added to the
 * weighted average, so a return takes out exactly what the purchase put in (audit RA-07).
 */
function purchaseCostPerBase(lines: any[]): Map<string, number> {
  const qty = new Map<string, number>();
  const cost = new Map<string, number>();
  for (const l of lines || []) {
    const k = l.productId.toString();
    qty.set(k, (qty.get(k) || 0) + lineBaseQuantity(l));
    cost.set(
      k,
      (cost.get(k) || 0) +
        Math.max(0, Number(l.total || 0) - Number(l.taxAmount || 0)),
    );
  }
  const out = new Map<string, number>();
  for (const [k, q] of qty) if (q > 0) out.set(k, (cost.get(k) || 0) / q);
  return out;
}

@Injectable()
export class PurchaseReturnsService {
  constructor(private prisma: PrismaService) {}

  /**
   * Bring paid / due of the parent purchase in line with its active returns. Money the bill no longer
   * needs becomes the supplier's credit (or pays an older bill), except what was refunded in cash.
   */
  private async refreshPurchaseDue(tx: any, purchaseId: bigint, refunded = 0) {
    const purchase = await tx.purchase.findUnique({
      where: { id: purchaseId },
    });
    if (!purchase) return;
    const allReturns = await tx.purchaseReturn.findMany({
      where: { purchaseId, deletedAt: null },
      select: { totalAmount: true },
    });
    const returned = allReturns.reduce(
      (sum: number, r: any) => sum + Number(r.totalAmount || 0),
      0,
    );
    const grandTotal = Number(purchase.grandTotal || 0);
    const paid = await settleDocument(tx, "purchase", {
      doc: purchase,
      payments: await loadDocumentPayments(
        tx,
        "purchase",
        purchase,
        purchase.supplierId,
      ),
      partyId: purchase.supplierId ?? null,
      billTotal: grandTotal - returned,
      posted: isStockedStatus(purchase.status),
      refunded,
    });
    await tx.purchase.update({
      where: { id: purchaseId },
      data: { paid, ...derivePaymentState(grandTotal, paid, returned) },
    });
  }

  async create(createDto: CreatePurchaseReturnDto) {
    const {
      items,
      purchaseId,
      clientRequestId,
      refundAmount,
      refundMethod,
      ...returnData
    } = createDto as any;
    const purchaseIdBigInt = BigInt(purchaseId);

    if (clientRequestId) {
      const already = await this.prisma.purchaseReturn.findFirst({
        where: { clientRequestId, deletedAt: null },
      });
      if (already) return this.findOne(already.id);
    }

    const purchase = await this.prisma.purchase.findFirst({
      where: { id: purchaseIdBigInt, deletedAt: null },
    });
    if (!purchase) {
      throw new NotFoundException(`Purchase with id ${purchaseId} not found`);
    }
    if (isCancelledStatus(purchase.status)) {
      throw new BadRequestException(
        "Cannot create a return for a cancelled purchase",
      );
    }
    // Goods that were never received cannot be sent back (audit RET-02)
    if (!isStockedStatus(purchase.status)) {
      throw new BadRequestException(
        `Cannot return goods from a purchase in status '${purchase.status}'`,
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

    const returnNumber = returnData.returnNumber || generateReturnNumber("PRT");

    try {
      return await this.prisma.$transaction(
        async (tx) => {
          await lockParties(tx, "purchase", [purchase.supplierId]);
          await assertYearOpen(tx, returnData.returnDate);
          const originalItems = await tx.purchaseItem.findMany({
            where: { purchaseId: purchaseIdBigInt, deletedAt: null },
            include: { productUnit: true },
          });
          const previousReturnItems = await attachProductUnits(
            tx,
            await tx.purchaseReturnItem.findMany({
              where: {
                purchaseReturn: {
                  purchaseId: purchaseIdBigInt,
                  deletedAt: null,
                },
                deletedAt: null,
              },
            }),
          );

          const resolvedItems = await resolveReturnLines(tx, {
            label: "purchase",
            originalLines: originalItems,
            previousReturnLines: previousReturnItems,
            items,
            totalAmount,
            bill: purchase,
          });

          const purchaseReturn = await tx.purchaseReturn.create({
            data: {
              ...returnData,
              clientRequestId: clientRequestId || null,
              purchaseId: purchaseIdBigInt,
              returnNumber,
              returnDate: new Date(returnData.returnDate),
              status: returnData.status || "Returned",
              items: {
                create: resolvedItems.map((item) => ({
                  productId: item.productId,
                  productUnitId: item.productUnitId,
                  quantity: Number(item.quantity),
                  unitPrice: Number(item.unitPrice),
                  taxAmount: Number(item.taxAmount || 0),
                  discount: Number(item.discount || 0),
                  total: Number(item.total),
                  baseQuantity: item.baseQuantity,
                })),
              },
            },
            include: { items: { include: { product: true } }, purchase: true },
          });

          const resolvedWarehouseId = await resolveWarehouseId(
            tx,
            purchase.warehouseId,
          );
          if (resolvedWarehouseId) {
            const costPerBase = purchaseCostPerBase(originalItems);
            for (const item of resolvedItems) {
              const unitCost = costPerBase.get(item.productId.toString());
              if (unitCost !== undefined) {
                await reverseAverageCost(
                  tx,
                  item.productId,
                  item.baseQuantity,
                  unitCost,
                );
              }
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
                  transactionType: "PURCHASE_RETURN",
                  referenceId: `PURCHASE-RETURN-${purchaseReturn.id}`,
                  unitId: item.unitId,
                  unitQuantity: -Number(item.quantity),
                  baseQuantity: -item.baseQuantity,
                },
              });
              await tx.product.update({
                where: { id: item.productId },
                data: { version: { increment: 1 }, updatedAt: new Date() },
              });
            }
          }

          // Cash received back from the supplier (audit RET-04)
          if (refund > 0) {
            const bankAccountId = await accountForMethod(tx, refundMethod);
            await moveAccount(tx, bankAccountId, refund);
            await tx.payment.create({
              data: {
                bankAccountId,
                paymentDate: new Date(),
                amount: refund,
                paymentMethod: normalizePaymentMethod(refundMethod),
                referenceNumber: returnNumber,
                type: "receive",
                notes: `Refund for purchase return ${returnNumber}`,
                supplierId: purchase.supplierId,
              },
            });
          }

          await this.refreshPurchaseDue(tx, purchaseIdBigInt, refund);

          if (purchase.supplierId) {
            await recalculateSupplierBalance(tx, purchase.supplierId);
          }

          return purchaseReturn;
        },
        { maxWait: 10000, timeout: 30000 },
      );
    } catch (err: any) {
      if (clientRequestId && err?.code === "P2002") {
        const winner = await this.prisma.purchaseReturn.findFirst({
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
    return this.prisma.purchaseReturn.findMany({
      where: { deletedAt: null },
      include: {
        purchase: { include: { supplier: true } },
        items: { include: { product: true } },
      },
      orderBy: { id: "desc" },
    });
  }

  async findOne(id: bigint) {
    const item = await this.prisma.purchaseReturn.findFirst({
      where: { id, deletedAt: null },
      include: {
        purchase: { include: { supplier: true } },
        items: { include: { product: true } },
      },
    });
    if (!item) {
      throw new NotFoundException("Purchase return not found");
    }
    return item;
  }

  async remove(id: bigint) {
    const item = await this.findOne(id);

    return this.prisma.$transaction(async (tx) => {
      await lockParties(tx, "purchase", [item.purchase?.supplierId]);
      // Claim the row first so two concurrent deletes cannot both reverse stock (audit RET-05)
      const claimed = await tx.purchaseReturn.updateMany({
        where: { id, deletedAt: null },
        data: { deletedAt: new Date() },
      });
      if (!claimed || claimed.count !== 1)
        throw new NotFoundException("Purchase return not found");
      await assertYearOpen(tx, item.returnDate);
      if (tx.purchaseReturnItem?.updateMany) {
        await tx.purchaseReturnItem.updateMany({
          where: { purchaseReturnId: id },
          data: { deletedAt: new Date() },
        });
      }

      // Put the returned goods back in stock
      const targetWarehouseId = await resolveWarehouseId(
        tx,
        item.purchase?.warehouseId,
      );
      if (targetWarehouseId && item.items && item.items.length > 0) {
        const retItems = await attachProductUnits(tx, item.items as any[]);
        const purchaseLines =
          item.purchaseId && tx.purchaseItem?.findMany
            ? await tx.purchaseItem.findMany({
                where: { purchaseId: item.purchaseId, deletedAt: null },
                include: { productUnit: true },
              })
            : [];
        const costPerBase = purchaseCostPerBase(purchaseLines);
        for (const retItem of retItems as any[]) {
          const baseQty = round4(lineBaseQuantity(retItem));
          const unitCost = costPerBase.get(retItem.productId.toString());
          if (unitCost !== undefined) {
            await updateAverageCost(
              tx,
              retItem.productId,
              baseQty,
              baseQty * unitCost,
            );
          }
          await applyStockDelta(tx, {
            productId: retItem.productId,
            warehouseId: targetWarehouseId,
            delta: baseQty,
          });
          await tx.stockTransaction.create({
            data: {
              productId: retItem.productId,
              warehouseId: targetWarehouseId,
              transactionType: "PURCHASE_RETURN_CANCELLED",
              referenceId: `PURCHASE-RETURN-${item.id}`,
              unitId:
                retItem.productUnit?.unitId ??
                retItem.product?.baseUnitId ??
                null,
              unitQuantity: Number(retItem.quantity),
              baseQuantity: baseQty,
            },
          });
          await tx.product.update({
            where: { id: retItem.productId },
            data: { version: { increment: 1 }, updatedAt: new Date() },
          });
        }
      }

      if (item.returnNumber) {
        await voidPayments(tx, {
          referenceNumber: item.returnNumber,
          supplierId: item.purchase?.supplierId ?? null,
          type: "receive",
        });
      }

      await this.refreshPurchaseDue(tx, item.purchaseId);
      // The bill is owed in full again: credit the return had given is used on it first
      if (item.purchase?.supplierId) {
        await payFromFreeCredit(
          tx,
          "purchase",
          item.purchase.supplierId,
          item.purchaseId,
          Number(item.totalAmount || 0),
        );
      }

      if (item.purchase?.supplierId) {
        await recalculateSupplierBalance(tx, item.purchase.supplierId);
      }

      return { ...item, deletedAt: new Date() };
    });
  }
}
