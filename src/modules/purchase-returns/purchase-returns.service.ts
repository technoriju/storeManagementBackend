import { Injectable, NotFoundException, BadRequestException } from "@nestjs/common";
import { PrismaService } from "../../infrastructure/data-access/prisma/prisma.service";
import { CreatePurchaseReturnDto } from "./dto/create-purchase-return.dto";
import { recalculateSupplierBalance } from "../suppliers/suppliers.service";
import {
  applyStockDelta,
  isCancelledStatus,
  round4,
  strictStockEnabled,
} from "../inventory/stock-ledger.helper";

@Injectable()
export class PurchaseReturnsService {
  constructor(private prisma: PrismaService) {}

  async create(createDto: CreatePurchaseReturnDto) {
    const { items, purchaseId, ...returnData } = createDto;
    const purchaseIdBigInt = BigInt(purchaseId);

    const purchase = await this.prisma.purchase.findFirst({
      where: { id: purchaseIdBigInt, deletedAt: null },
    });
    if (!purchase) {
      throw new NotFoundException(`Purchase with id ${purchaseId} not found`);
    }
    if (isCancelledStatus(purchase.status)) {
      throw new BadRequestException("Cannot create a return for a cancelled purchase");
    }
    if (!items || items.length === 0) {
      throw new BadRequestException("A return must contain at least one item");
    }
    for (const it of items) {
      if (!(Number(it.quantity) > 0)) {
        throw new BadRequestException("Return quantity must be greater than zero");
      }
    }

    const returnNumber = returnData.returnNumber || `PRT-${Date.now().toString().slice(-6)}`;

    return this.prisma.$transaction(async (tx) => {
      // Original purchase lines and earlier returns (used for unit resolution and over-return checks)
      const originalItems: any[] = tx.purchaseItem?.findMany
        ? await tx.purchaseItem.findMany({
            where: { purchaseId: purchaseIdBigInt, deletedAt: null },
            include: { productUnit: true },
          })
        : [];
      const boughtBase = new Map<string, number>();
      for (const oi of originalItems) {
        const f = oi.productUnit?.conversionFactor ? Number(oi.productUnit.conversionFactor) : 1;
        const k = oi.productId.toString();
        boughtBase.set(k, (boughtBase.get(k) || 0) + Number(oi.quantity) * f);
      }
      const returnedBase = new Map<string, number>();
      if (tx.purchaseReturnItem?.findMany) {
        const prevItems: any[] = await tx.purchaseReturnItem.findMany({
          where: { purchaseReturn: { purchaseId: purchaseIdBigInt, deletedAt: null }, deletedAt: null },
        });
        const prevPuIds = Array.from(new Set(prevItems.filter((r) => r.productUnitId).map((r) => r.productUnitId)));
        const prevPus: any[] = prevPuIds.length && tx.productUnit?.findMany
          ? await tx.productUnit.findMany({ where: { id: { in: prevPuIds as bigint[] } } })
          : [];
        const fById = new Map(prevPus.map((pu) => [pu.id.toString(), Number(pu.conversionFactor || 1)]));
        for (const r of prevItems) {
          const f = r.productUnitId ? fById.get(r.productUnitId.toString()) ?? 1 : 1;
          const k = r.productId.toString();
          returnedBase.set(k, (returnedBase.get(k) || 0) + Number(r.quantity) * f);
        }
      }
      const requestedBase = new Map<string, number>();

      // 1. Resolve product units and quantities
      const resolvedItems: any[] = [];
      for (const item of items) {
        const prodId = BigInt(item.productId);
        const product = await tx.product.findUnique({
          where: { id: prodId },
          include: { productUnits: true },
        });
        if (!product) throw new NotFoundException(`Product ${item.productId} not found`);

        let puId = item.productUnitId ? BigInt(item.productUnitId) : null;
        let pu = puId ? await tx.productUnit.findUnique({ where: { id: puId } }) : null;

        if (!pu) {
          // Prefer the unit the goods were originally bought in, so the factor matches the purchase
          const original = originalItems.find((oi) => oi.productId === prodId);
          if (original?.productUnit) pu = original.productUnit;
        }
        if (!pu) {
          if (product.defaultPurchaseUnitId) {
            pu = await tx.productUnit.findUnique({ where: { id: product.defaultPurchaseUnitId } });
          } else if (product.productUnits && product.productUnits.length > 0) {
            pu = product.productUnits[0];
          }
        }

        const conversionFactor = pu ? Number(pu.conversionFactor || 1) : 1;
        const baseQuantity = round4(Number(item.quantity) * conversionFactor);
        const rk = prodId.toString();
        requestedBase.set(rk, (requestedBase.get(rk) || 0) + baseQuantity);

        resolvedItems.push({
          ...item,
          productId: prodId,
          productUnitId: pu ? pu.id : null,
          unitId: pu?.unitId ?? (product.baseUnitId || 1),
          baseQuantity,
        });
      }

      // Never return more than was bought minus what has already been returned
      if (originalItems.length > 0) {
        for (const [k, req] of requestedBase) {
          if (!boughtBase.has(k)) {
            throw new BadRequestException(`Product ${k} was not bought on this purchase`);
          }
          const available = (boughtBase.get(k) || 0) - (returnedBase.get(k) || 0);
          if (req > available + 0.0001) {
            throw new BadRequestException(
              `Return quantity for product ${k} exceeds the returnable quantity (${round4(Math.max(0, available))})`,
            );
          }
        }
      }

      // 2. Create PurchaseReturn
      const purchaseReturn = await tx.purchaseReturn.create({
        data: {
          ...returnData,
          purchaseId: purchaseIdBigInt,
          returnNumber,
          returnDate: new Date(returnData.returnDate),
          status: returnData.status || "Received",
          items: {
            create: resolvedItems.map((item) => ({
              productId: item.productId,
              productUnitId: item.productUnitId,
              quantity: Number(item.quantity),
              unitPrice: Number(item.unitPrice),
              taxAmount: Number(item.taxAmount || 0),
              discount: Number(item.discount || 0),
              total: Number(item.total),
            })),
          },
        },
        include: { items: { include: { product: true } }, purchase: true },
      });

      // 3. Deduct stock from warehouse inventory (returned back to supplier)
      let resolvedWarehouseId = purchase.warehouseId;
      if (!resolvedWarehouseId) {
        const defaultWh = await tx.warehouse.findFirst({ where: { deletedAt: null } }) || (await tx.warehouse.findFirst());
        resolvedWarehouseId = defaultWh ? defaultWh.id : null;
      }

      if (resolvedWarehouseId) {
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
              transactionType: "PURCHASE_RETURN",
              referenceId: `PURCHASE-RETURN-${purchaseReturn.id}`,
              unitId: item.unitId,
              unitQuantity: -Number(item.quantity),
              baseQuantity: -item.baseQuantity,
            },
          });
        }

        for (const item of resolvedItems) {
          try {
            await tx.product.update({
              where: { id: item.productId },
              data: { version: { increment: 1 }, updatedAt: new Date() },
            });
          } catch (_) {}
        }
      }

      // 4. Update parent purchase due and payment status
      const allReturns = await tx.purchaseReturn.findMany({
        where: { purchaseId: purchaseIdBigInt, deletedAt: null },
        select: { totalAmount: true },
      });
      const totalReturned = allReturns.reduce((sum, r) => sum + Number(r.totalAmount || 0), 0);
      const originalGrandTotal = Number(purchase.grandTotal || 0);
      const paidAmt = Number(purchase.paid || 0);
      const effectiveTotal = Math.max(0, originalGrandTotal - totalReturned);
      const newDue = Math.max(0, Number((effectiveTotal - paidAmt).toFixed(2)));
      let newPayStatus = purchase.paymentStatus;
      if (newDue === 0 && (paidAmt > 0 || effectiveTotal === 0)) {
        newPayStatus = "Paid";
      } else if (paidAmt > 0) {
        newPayStatus = "Partial";
      } else {
        newPayStatus = "Unpaid";
      }

      await tx.purchase.update({
        where: { id: purchaseIdBigInt },
        data: {
          due: newDue,
          paymentStatus: newPayStatus,
        },
      });

      if (purchase.supplierId) {
        await recalculateSupplierBalance(tx, purchase.supplierId);
      }

      return purchaseReturn;
    }, { maxWait: 10000, timeout: 30000 });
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

    return this.prisma.$transaction(async (tx) => {
      // 1. Soft-delete the return
      const result = await tx.purchaseReturn.update({
        where: { id },
        data: { deletedAt: new Date() },
      });

      // 2. Soft-delete the return items
      if (tx.purchaseReturnItem?.updateMany) {
        await tx.purchaseReturnItem.updateMany({
          where: { purchaseReturnId: id },
          data: { deletedAt: new Date() },
        });
      }

      // 3. Restore warehouse stock
      let targetWarehouseId = item.purchase?.warehouseId;
      if (!targetWarehouseId) {
        const defaultWh = await tx.warehouse.findFirst({ where: { deletedAt: null } }) || (await tx.warehouse.findFirst());
        targetWarehouseId = defaultWh ? defaultWh.id : null;
      }

      if (targetWarehouseId && item.items && item.items.length > 0) {
        for (const retItem of item.items) {
          let convFactor = 1;
          let targetUnitId = retItem.product?.baseUnitId ?? null;
          if (retItem.productUnitId) {
            const pu = await tx.productUnit.findUnique({ where: { id: retItem.productUnitId } });
            if (pu?.conversionFactor) convFactor = Number(pu.conversionFactor);
            if (pu?.unitId) targetUnitId = pu.unitId;
          }
          const baseQty = Number(retItem.quantity) * convFactor;

          await applyStockDelta(tx, {
            productId: retItem.productId,
            warehouseId: targetWarehouseId,
            delta: round4(baseQty),
          });

          await tx.stockTransaction.create({
            data: {
              productId: retItem.productId,
              warehouseId: targetWarehouseId,
              transactionType: "PURCHASE_RETURN_CANCELLED",
              referenceId: `PURCHASE-RETURN-${item.id}`,
              unitId: targetUnitId,
              unitQuantity: Number(retItem.quantity),
              baseQuantity: baseQty,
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

      // 4. Recalculate parent purchase due and payment status after return removal
      const allReturns = await tx.purchaseReturn.findMany({
        where: { purchaseId: item.purchaseId, deletedAt: null },
        select: { totalAmount: true },
      });
      const totalReturned = allReturns.reduce((sum, r) => sum + Number(r.totalAmount || 0), 0);
      const currentPurchase = await tx.purchase.findUnique({ where: { id: item.purchaseId } });
      if (currentPurchase) {
        const originalGrandTotal = Number(currentPurchase.grandTotal || 0);
        const paidAmt = Number(currentPurchase.paid || 0);
        const effectiveTotal = Math.max(0, originalGrandTotal - totalReturned);
        const newDue = Math.max(0, Number((effectiveTotal - paidAmt).toFixed(2)));
        let newPayStatus = currentPurchase.paymentStatus;
        if (newDue === 0 && (paidAmt > 0 || effectiveTotal === 0)) {
          newPayStatus = "Paid";
        } else if (paidAmt > 0) {
          newPayStatus = "Partial";
        } else {
          newPayStatus = "Unpaid";
        }

        await tx.purchase.update({
          where: { id: item.purchaseId },
          data: {
            due: newDue,
            paymentStatus: newPayStatus,
          },
        });
      }

      // 5. Recalculate supplier balance
      if (item.purchase?.supplierId) {
        await recalculateSupplierBalance(tx, item.purchase.supplierId);
      }

      return result;
    });
  }
}
