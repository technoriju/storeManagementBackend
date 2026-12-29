import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { assertYearOpen } from "../../common/financial-year";
import { PrismaService } from "../../infrastructure/data-access/prisma/prisma.service";
import { requestContext } from "../../common/request-context";
import {
  applyStockDelta,
  requireWarehouseId,
  resolveLineUnit,
} from "../inventory/stock-ledger.helper";
import { CreateStockTransferDto } from "./dto/create-stock-transfer.dto";

/** Goods moved from one warehouse to another. The total stock and the cost of a product stay the same. */
@Injectable()
export class StockTransfersService {
  constructor(private readonly prisma: PrismaService) {}

  private readonly include = {
    fromWarehouse: { select: { id: true, name: true } },
    toWarehouse: { select: { id: true, name: true } },
    items: {
      include: {
        product: {
          select: {
            id: true,
            name: true,
            sku: true,
            baseUnit: { select: { shortName: true, name: true } },
            subUnit: { select: { name: true } },
          },
        },
      },
    },
  };

  findAll() {
    return this.prisma.stockTransfer.findMany({
      where: { deletedAt: null },
      include: this.include,
      orderBy: { id: "desc" },
    });
  }

  /** Both sides of one line. The side that gives never goes below zero. */
  private async move(
    tx: any,
    o: {
      transferId: bigint;
      item: any;
      unitId: number | null;
      name: string;
      from: { id: number; name: string };
      to: { id: number; name: string };
      type: "TRANSFER" | "TRANSFER_CANCELLED";
    },
  ) {
    const { item } = o;
    const qty = Number(item.baseQuantity);
    try {
      await applyStockDelta(tx, {
        productId: item.productId,
        warehouseId: o.from.id,
        delta: -qty,
        strict: true,
      });
    } catch (e) {
      if (!(e instanceof ConflictException)) throw e;
      const bal = await tx.stockBalance.findFirst({
        where: { productId: item.productId, warehouseId: o.from.id },
      });
      throw new ConflictException(
        `${o.name}: only ${Number(bal?.quantity || 0)} in ${o.from.name}, ${qty} needed`,
      );
    }
    await applyStockDelta(tx, {
      productId: item.productId,
      warehouseId: o.to.id,
      delta: qty,
    });
    for (const [warehouse, sign] of [
      [o.from, -1],
      [o.to, 1],
    ] as const) {
      await tx.stockTransaction.create({
        data: {
          productId: item.productId,
          warehouseId: warehouse.id,
          transactionType: `${o.type}_${sign < 0 ? "OUT" : "IN"}`,
          referenceId: `TRANSFER-${o.transferId}`,
          unitId: o.unitId,
          unitQuantity: sign * Number(item.quantity),
          baseQuantity: sign * qty,
          userId: requestContext.getStore()?.userId ?? null,
          notes: `${o.from.name} to ${o.to.name}`,
        },
      });
    }
    await tx.product.update({
      where: { id: item.productId },
      data: { version: { increment: 1 }, updatedAt: new Date() },
    });
  }

  async create(dto: CreateStockTransferDto) {
    const { clientRequestId } = dto;
    const saved = () =>
      this.prisma.stockTransfer.findFirst({
        where: { clientRequestId, deletedAt: null },
        include: this.include,
      });
    if (clientRequestId) {
      const already = await saved();
      if (already) return already;
    }
    if (dto.fromWarehouseId === dto.toWarehouseId)
      throw new BadRequestException("Choose two different warehouses");
    if (
      new Set(dto.items.map((i) => String(i.productId))).size !==
      dto.items.length
    )
      throw new BadRequestException("A product is in this transfer twice");

    try {
      return await this.prisma.$transaction(async (tx) => {
        await assertYearOpen(tx, dto.transferDate ?? new Date());
        await requireWarehouseId(tx, dto.fromWarehouseId);
        await requireWarehouseId(tx, dto.toWarehouseId);

        // One order of products for every transfer, so two at once cannot lock each other
        const lines: any[] = [];
        for (const i of [...dto.items].sort(
          (a, b) => Number(a.productId) - Number(b.productId),
        )) {
          const product: any = await tx.product.findUnique({
            where: { id: BigInt(i.productId) },
            include: { productUnits: true },
          });
          if (!product || product.deletedAt)
            throw new NotFoundException(`Product ${i.productId} not found`);
          const unit = resolveLineUnit(product, i);
          lines.push({
            productId: product.id,
            quantity: i.quantity,
            unitType: unit.unitType,
            baseQuantity: unit.baseQuantity,
            unitId: unit.unitId,
            name: product.name,
          });
        }

        const transfer = await tx.stockTransfer.create({
          data: {
            transferDate: dto.transferDate
              ? new Date(dto.transferDate)
              : new Date(),
            fromWarehouseId: dto.fromWarehouseId,
            toWarehouseId: dto.toWarehouseId,
            notes: dto.notes || null,
            userId: requestContext.getStore()?.userId ?? null,
            deviceId: dto.deviceId || null,
            clientRequestId: clientRequestId || null,
            items: {
              create: lines.map(({ unitId, name, ...line }) => line),
            },
          },
          include: this.include,
        });
        for (const { unitId, name, ...item } of lines)
          await this.move(tx, {
            transferId: transfer.id,
            item,
            unitId,
            name,
            from: transfer.fromWarehouse,
            to: transfer.toWarehouse,
            type: "TRANSFER",
          });
        return transfer;
      });
    } catch (err: any) {
      if (clientRequestId && err?.code === "P2002") {
        const winner = await saved();
        if (winner) return winner;
      }
      throw err;
    }
  }

  /** Undo: the goods go back, as long as the receiving warehouse still has them. */
  async remove(id: bigint) {
    const transfer = await this.prisma.stockTransfer.findFirst({
      where: { id, deletedAt: null },
      include: this.include,
    });
    if (!transfer) throw new NotFoundException("Stock transfer not found");
    return this.prisma.$transaction(async (tx) => {
      // Claim the row so a double delete cannot move the goods twice
      const claimed = await tx.stockTransfer.updateMany({
        where: { id, deletedAt: null },
        data: {
          deletedAt: new Date(),
          status: "CANCELLED",
          version: { increment: 1 },
        },
      });
      if (claimed.count !== 1)
        throw new NotFoundException("Stock transfer not found");
      await assertYearOpen(tx, transfer.transferDate);
      for (const item of [...transfer.items].sort(
        (a, b) => Number(a.productId) - Number(b.productId),
      ))
        await this.move(tx, {
          transferId: id,
          item,
          unitId: null,
          name: item.product.name,
          from: transfer.toWarehouse,
          to: transfer.fromWarehouse,
          type: "TRANSFER_CANCELLED",
        });
      return { success: true, id: id.toString() };
    });
  }
}
