import { Injectable, NotFoundException, BadRequestException } from "@nestjs/common";
import { PrismaService } from "../../infrastructure/data-access/prisma/prisma.service";
import { CreateSaleReturnDto } from "./dto/create-sale-return.dto";
import { recalculateCustomerBalance } from "../customers/customers.service";
import {
  applyStockDelta,
  isCancelledStatus,
  resolveWarehouseId,
  round4,
  strictStockEnabled,
} from "../inventory/stock-ledger.helper";

const RETURN_EPSILON = 0.0001;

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
    const totalReturned = allReturns.reduce((sum: number, r: any) => sum + Number(r.totalAmount || 0), 0);
    const paidAmt = Number(sale.paid || 0);
    const effectiveTotal = Math.max(0, Number(sale.grandTotal || 0) - totalReturned);
    const newDue = Math.max(0, Number((effectiveTotal - paidAmt).toFixed(2)));
    let newPayStatus: string;
    if (newDue === 0 && (paidAmt > 0 || effectiveTotal === 0)) newPayStatus = "Paid";
    else if (paidAmt > 0) newPayStatus = "Partial";
    else newPayStatus = "Unpaid";

    await tx.sale.update({
      where: { id: saleId },
      data: { due: newDue, paymentStatus: newPayStatus },
    });
  }

  /**
   * Base-unit factor for a returned line.
   * Mirrors SalesService: stock is held in the smallest unit, a 'base' (e.g. Box) line is
   * quantity x conversionRate, a 'sub' (e.g. Piece) line is quantity x 1.
   * When the returned line is in the same unit as the original sale line we reuse that exact factor.
   */
  private resolveFactor(item: any, product: any, pu: any, matchingSaleItem: any, soldFactor: number | null): number {
    if (pu && item.productUnitId) return Number(pu.conversionFactor || 1);

    const soldType = matchingSaleItem?.unitType;
    const sameUnit = !item.unitType || !soldType || item.unitType === soldType;
    if (soldFactor !== null && sameUnit) return soldFactor;

    if (item.unitType === "base") {
      return Number(item.conversionRate || matchingSaleItem?.conversionRate || product.conversionRate || 1) || 1;
    }
    if (item.unitType === "sub") return 1;
    return pu ? Number(pu.conversionFactor || 1) : 1;
  }

  async create(createDto: CreateSaleReturnDto) {
    const { items, saleId, ...returnData } = createDto;
    const saleIdBigInt = BigInt(saleId);

    const sale = await this.prisma.sale.findFirst({
      where: { id: saleIdBigInt, deletedAt: null },
    });
    if (!sale) {
      throw new NotFoundException(`Sale with id ${saleId} not found`);
    }
    if (isCancelledStatus(sale.status)) {
      throw new BadRequestException("Cannot create a return for a cancelled sale");
    }
    if (!items || items.length === 0) {
      throw new BadRequestException("A return must contain at least one item");
    }
    for (const it of items) {
      if (!(Number(it.quantity) > 0)) {
        throw new BadRequestException("Return quantity must be greater than zero");
      }
    }

    const returnNumber = returnData.returnNumber || `SRT-${Date.now().toString().slice(-6)}`;

    return this.prisma.$transaction(async (tx) => {
      const originalSaleItems = await tx.saleItem.findMany({
        where: { saleId: saleIdBigInt, deletedAt: null },
        include: { productUnit: true },
      });

      // Previously returned quantities (base units) per product
      const previousReturnItems = await tx.saleReturnItem.findMany({
        where: { saleReturn: { saleId: saleIdBigInt, deletedAt: null }, deletedAt: null },
      });
      const prevPuIds = Array.from(
        new Set(previousReturnItems.filter((r) => r.productUnitId).map((r) => r.productUnitId as bigint)),
      );
      const prevPus = prevPuIds.length
        ? await tx.productUnit.findMany({ where: { id: { in: prevPuIds } } })
        : [];
      const prevFactor = new Map<string, number>(
        prevPus.map((p) => [p.id.toString(), Number(p.conversionFactor || 1)] as [string, number]),
      );
      const alreadyReturned = new Map<string, number>();
      for (const r of previousReturnItems) {
        const f = r.productUnitId ? prevFactor.get(r.productUnitId.toString()) ?? 1 : 1;
        const k = r.productId.toString();
        alreadyReturned.set(k, (alreadyReturned.get(k) || 0) + Number(r.quantity) * f);
      }

      const soldBase = new Map<string, number>();
      for (const si of originalSaleItems) {
        const f = si.productUnit?.conversionFactor ? Number(si.productUnit.conversionFactor) : 1;
        const k = si.productId.toString();
        soldBase.set(k, (soldBase.get(k) || 0) + Number(si.quantity) * f);
      }

      const resolvedItems: any[] = [];
      const requestedBase = new Map<string, number>();
      for (const item of items) {
        const prodId = BigInt(item.productId);
        const product = await tx.product.findUnique({
          where: { id: prodId },
          include: { productUnits: true },
        });
        if (!product) throw new NotFoundException(`Product ${item.productId} not found`);

        const matchingSaleItem = originalSaleItems.find((si) => si.productId === prodId);
        if (!matchingSaleItem) {
          throw new BadRequestException(`Product ${item.productId} was not sold on this invoice`);
        }

        let pu: any = item.productUnitId ? await tx.productUnit.findUnique({ where: { id: BigInt(item.productUnitId) } }) : null;
        const soldPu: any = matchingSaleItem.productUnit || null;
        if (!pu) pu = soldPu;
        const soldFactor = soldPu?.conversionFactor ? Number(soldPu.conversionFactor) : null;

        const factor = this.resolveFactor(item, product, pu, matchingSaleItem, soldFactor);
        const baseQuantity = round4(Number(item.quantity) * factor);

        const k = prodId.toString();
        requestedBase.set(k, (requestedBase.get(k) || 0) + baseQuantity);

        resolvedItems.push({
          ...item,
          productId: prodId,
          productUnitId: pu ? pu.id : null,
          unitId: pu?.unitId ?? (product.baseUnitId || 1),
          baseQuantity,
        });
      }

      // Validate: never return more than sold minus what was already returned
      for (const [k, req] of requestedBase) {
        const available = (soldBase.get(k) || 0) - (alreadyReturned.get(k) || 0);
        if (req > available + RETURN_EPSILON) {
          throw new BadRequestException(
            `Return quantity for product ${k} exceeds the returnable quantity (${round4(Math.max(0, available))})`,
          );
        }
      }

      const saleReturn = await tx.saleReturn.create({
        data: {
          ...returnData,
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
            })),
          },
        },
        include: { items: { include: { product: true } }, sale: true },
      });

      // Restock into the warehouse the goods were sold from (no hard-coded fallback id)
      const targetWarehouseId = await resolveWarehouseId(tx, sale.warehouseId);
      if (!targetWarehouseId) {
        throw new BadRequestException("No warehouse is configured to receive the returned stock");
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

      await this.refreshSaleDue(tx, saleIdBigInt);

      if (sale.customerId) {
        await recalculateCustomerBalance(tx, sale.customerId);
      }

      return saleReturn;
    }, { maxWait: 10000, timeout: 30000 });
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
      const result = await tx.saleReturn.update({
        where: { id },
        data: { deletedAt: new Date() },
      });
      await tx.saleReturnItem.updateMany({
        where: { saleReturnId: id },
        data: { deletedAt: new Date() },
      });

      // Take the previously restocked quantity back out of the warehouse
      const targetWarehouseId = await resolveWarehouseId(tx, item.sale?.warehouseId);
      if (targetWarehouseId && item.items && item.items.length > 0) {
        const puIds = Array.from(
          new Set(item.items.filter((i) => i.productUnitId).map((i) => i.productUnitId as bigint)),
        );
        const pus = puIds.length ? await tx.productUnit.findMany({ where: { id: { in: puIds } } }) : [];
        const puById = new Map<string, any>(pus.map((p) => [p.id.toString(), p] as [string, any]));

        for (const retItem of item.items) {
          const pu: any = retItem.productUnitId ? puById.get(retItem.productUnitId.toString()) : null;
          const factor = pu?.conversionFactor ? Number(pu.conversionFactor) : 1;
          const baseQty = round4(Number(retItem.quantity) * factor);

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
              unitId: pu?.unitId ?? retItem.product?.baseUnitId ?? null,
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

      await this.refreshSaleDue(tx, item.saleId);

      if (item.sale?.customerId) {
        await recalculateCustomerBalance(tx, item.sale.customerId);
      }
      return result;
    });
  }
}
