import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from "@nestjs/common";
import { PrismaService } from "../../infrastructure/data-access/prisma/prisma.service";
import { AddStockDto } from "./dto/add-stock.dto";
import { AdjustStockDto, StockAdjustmentType } from "./dto/adjust-stock.dto";
import { QueryStockDto } from "./dto/query-stock.dto";
import {
  applyStockDelta,
  findDefaultWarehouse,
  stockUnitCost,
  updateAverageCost,
} from "./stock-ledger.helper";

@Injectable()
export class InventoryService {
  constructor(private readonly prisma: PrismaService) {}

  private async getOrCreateDefaultWarehouse(): Promise<number> {
    const existingWarehouse = await findDefaultWarehouse(this.prisma);
    if (existingWarehouse) {
      return existingWarehouse.id;
    }

    let branch =
      (await this.prisma.branch.findFirst({ where: { deletedAt: null } })) ||
      (await this.prisma.branch.findFirst());

    if (!branch) {
      let company = await this.prisma.company.findFirst({
        where: { deletedAt: null },
      });
      if (!company) {
        company = await this.prisma.company.create({
          data: { name: "Main Company", status: "ACTIVE" },
        });
      }
      branch = await this.prisma.branch.create({
        data: { name: "Main Branch", companyId: company.id, status: "ACTIVE" },
      });
    }

    const newWarehouse = await this.prisma.warehouse.create({
      data: {
        name: "Default Warehouse",
        branchId: branch.id,
        status: "ACTIVE",
      },
    });

    return newWarehouse.id;
  }

  async getStocks(query: QueryStockDto) {
    const whereClause: any = {
      deletedAt: null,
    };

    if (query.categoryId) {
      whereClause.categoryId = Number(query.categoryId);
    }
    if (query.brandId) {
      whereClause.brandId = Number(query.brandId);
    }

    if (query.search && query.search.trim()) {
      const q = query.search.trim();
      whereClause.OR = [
        { name: { contains: q } },
        { sku: { contains: q } },
        { productCode: { contains: q } },
        { barcode: { contains: q } },
      ];
    }

    const products = await this.prisma.product.findMany({
      where: whereClause,
      include: {
        category: { select: { id: true, name: true } },
        subCategory: { select: { id: true, name: true } },
        brand: { select: { id: true, name: true } },
        baseUnit: { select: { id: true, name: true, shortName: true } },
        stockBalances: {
          include: {
            warehouse: { select: { id: true, name: true } },
          },
        },
      },
      orderBy: { name: "asc" },
    });

    const targetWarehouseId = query.warehouseId
      ? Number(query.warehouseId)
      : undefined;

    let items = products.map((p) => {
      let filteredBalances = p.stockBalances || [];
      if (targetWarehouseId) {
        filteredBalances = filteredBalances.filter(
          (b) => b.warehouseId === targetWarehouseId,
        );
      }

      const currentStock = filteredBalances.reduce(
        (sum, b) => sum + Number(b.quantity || 0),
        0,
      );

      const purchasePrice = Number(p.purchasePrice || 0);
      const retailPrice = Number(p.retailPrice || 0);
      const lowStockLevel = Number(p.lowStockLevel || 0);
      const stockValue = Number(
        (currentStock * (stockUnitCost(p) ?? 0)).toFixed(2),
      );

      let status = "IN_STOCK";
      if (currentStock <= 0) {
        status = "OUT_OF_STOCK";
      } else if (lowStockLevel > 0 && currentStock <= lowStockLevel) {
        status = "LOW_STOCK";
      }

      return {
        id: p.id.toString(),
        name: p.name,
        sku: p.sku,
        productCode: p.productCode,
        barcode: p.barcode,
        categoryId: p.categoryId,
        category: p.category,
        brandId: p.brandId,
        brand: p.brand,
        subCategory: p.subCategory,
        baseUnit: p.baseUnit,
        unit: p.baseUnit?.shortName || p.baseUnit?.name || "pcs",
        purchasePrice,
        retailPrice,
        lowStockLevel,
        currentStock,
        stockValue,
        // Sold more than was there, in at least one warehouse
        belowZero: filteredBalances.some((b) => Number(b.quantity || 0) < 0),
        status,
        warehouses: (p.stockBalances || []).map((b) => ({
          warehouseId: b.warehouseId,
          warehouseName: b.warehouse?.name || "Warehouse",
          quantity: Number(b.quantity || 0),
        })),
        createdAt: p.createdAt,
        updatedAt: p.updatedAt,
      };
    });

    // The cards count every product, also when only the low ones are listed
    const summary = {
      totalProducts: items.length,
      totalStockQuantity: Number(
        items.reduce((sum, item) => sum + item.currentStock, 0).toFixed(4),
      ),
      totalStockValue: Number(
        items.reduce((sum, item) => sum + item.stockValue, 0).toFixed(2),
      ),
      lowStockCount: items.filter((item) => item.status === "LOW_STOCK").length,
      outOfStockCount: items.filter((item) => item.status === "OUT_OF_STOCK")
        .length,
      inStockCount: items.filter((item) => item.status === "IN_STOCK").length,
      belowZeroCount: items.filter((item) => item.belowZero).length,
    };

    if (query.status) {
      const filterStatus = query.status.toUpperCase();
      items = items.filter((item) =>
        filterStatus === "BELOW_ZERO"
          ? item.belowZero
          : item.status === filterStatus,
      );
    }

    // Pagination
    let paginatedItems = items;
    const page = query.page && query.page > 0 ? Number(query.page) : 1;
    const limit = query.limit && query.limit > 0 ? Number(query.limit) : 0;

    if (limit > 0) {
      const startIndex = (page - 1) * limit;
      paginatedItems = items.slice(startIndex, startIndex + limit);
    }

    return {
      items: paginatedItems,
      summary,
      total: items.length,
      page,
      limit: limit || items.length,
    };
  }

  async getSummary() {
    const stockData = await this.getStocks({});
    return stockData.summary;
  }

  /** Warehouse for a manual movement: a sent id must exist (audit STK-04/SAL-05). */
  private async resolveAdjustWarehouse(
    warehouseId?: string | number,
  ): Promise<number> {
    if (
      warehouseId !== undefined &&
      warehouseId !== null &&
      String(warehouseId) !== ""
    ) {
      const wh = await this.prisma.warehouse.findUnique({
        where: { id: Number(warehouseId) },
      });
      if (!wh || (wh as any).deletedAt)
        throw new BadRequestException(`Warehouse ${warehouseId} not found`);
      return wh.id;
    }
    return this.getOrCreateDefaultWarehouse();
  }

  async addStock(dto: AddStockDto, userId?: number | null) {
    const productId = BigInt(dto.productId);
    const product = await this.prisma.product.findUnique({
      where: { id: productId },
      include: { baseUnit: true },
    });

    if (!product || product.deletedAt) {
      throw new NotFoundException(`Product with ID ${dto.productId} not found`);
    }

    const warehouseId = await this.resolveAdjustWarehouse(dto.warehouseId);

    const qtyToAdd = Number(dto.quantity);
    if (isNaN(qtyToAdd) || qtyToAdd <= 0) {
      throw new BadRequestException("Quantity to add must be greater than 0");
    }

    // Same rule as adjustStock: a retried request with the same key is applied only once
    const clientRequestId = dto.clientRequestId
      ? String(dto.clientRequestId).trim()
      : null;
    const duplicateResult = async () => {
      const prior = await this.prisma.stockTransaction.findUnique({
        where: { clientRequestId: clientRequestId! },
      });
      if (!prior) return null;
      return {
        success: true,
        duplicate: true,
        productId: prior.productId.toString(),
        productName: product.name,
        warehouseId: prior.warehouseId,
        previousStock: null as number | null,
        quantityAdded: Number(prior.baseQuantity),
        newStock: null as number | null,
        transactionId: prior.id.toString(),
        referenceId: prior.referenceId,
      };
    };
    if (clientRequestId) {
      const dup = await duplicateResult();
      if (dup) return dup;
    }

    try {
      return await this.prisma.$transaction(async (tx) => {
        const existingBalance = await tx.stockBalance.findFirst({
          where: { productId, warehouseId },
        });
        const prevQty = existingBalance ? Number(existingBalance.quantity) : 0;

        // Average cost first (needs the quantity on hand before the stock-in)
        if (dto.unitCost !== undefined && Number(dto.unitCost) > 0) {
          await updateAverageCost(
            tx,
            productId,
            qtyToAdd,
            qtyToAdd * Number(dto.unitCost),
          );
        }

        // Atomic increment - no read-modify-write (audit STK-02)
        await applyStockDelta(tx, { productId, warehouseId, delta: qtyToAdd });

        const refId = dto.reference || dto.reason || `STK-IN-${Date.now()}`;
        const stockTx = await tx.stockTransaction.create({
          data: {
            productId,
            warehouseId,
            transactionType: "ADD_STOCK",
            referenceId: refId,
            clientRequestId,
            userId: userId ?? null,
            reason: dto.reason || null,
            notes: dto.notes || null,
            unitId: product.baseUnitId,
            unitQuantity: qtyToAdd,
            baseQuantity: qtyToAdd,
            unitCost: Number(dto.unitCost) > 0 ? Number(dto.unitCost) : null,
            status: "ACTIVE",
          },
        });

        await tx.product.update({
          where: { id: productId },
          data: {
            ...(dto.unitCost !== undefined && Number(dto.unitCost) > 0
              ? { purchasePrice: Number(dto.unitCost) }
              : {}),
            version: { increment: 1 },
            updatedAt: new Date(),
          },
        });

        return {
          success: true,
          productId: product.id.toString(),
          productName: product.name,
          warehouseId,
          previousStock: prevQty,
          quantityAdded: qtyToAdd,
          newStock: Number((prevQty + qtyToAdd).toFixed(4)),
          transactionId: stockTx.id.toString(),
          referenceId: refId,
        };
      });
    } catch (err: any) {
      if (clientRequestId && err?.code === "P2002") {
        const dup = await duplicateResult();
        if (dup) return dup;
      }
      throw err;
    }
  }

  async adjustStock(dto: AdjustStockDto, userId?: number | null) {
    const productId = BigInt(dto.productId);
    const product = await this.prisma.product.findUnique({
      where: { id: productId },
      include: { baseUnit: true },
    });

    if (!product || product.deletedAt) {
      throw new NotFoundException(`Product with ID ${dto.productId} not found`);
    }

    const warehouseId = await this.resolveAdjustWarehouse(dto.warehouseId);

    const inputQty = Number(dto.quantity);
    if (isNaN(inputQty) || inputQty < 0) {
      throw new BadRequestException("Quantity must be a valid positive number");
    }

    // Idempotency (audit STK-01): a retried adjustment with the same key is applied only once
    const clientRequestId = dto.clientRequestId
      ? String(dto.clientRequestId).trim()
      : null;
    const duplicateResult = async () => {
      const prior = await this.prisma.stockTransaction.findUnique({
        where: { clientRequestId: clientRequestId! },
      });
      if (!prior) return null;
      return {
        success: true,
        duplicate: true,
        productId: prior.productId.toString(),
        productName: product.name,
        warehouseId: prior.warehouseId,
        adjustmentType: dto.adjustmentType,
        delta: Number(prior.baseQuantity),
        previousStock: null as number | null,
        newStock: null as number | null,
        transactionId: prior.id.toString(),
        referenceId: prior.referenceId,
      };
    };
    if (clientRequestId) {
      const dup = await duplicateResult();
      if (dup) return dup;
    }

    try {
      return await this.prisma.$transaction(async (tx) => {
        // A recount (SET) must not race with sales: lock the balance row first (audit STK-02)
        if (
          dto.adjustmentType === StockAdjustmentType.SET &&
          typeof (tx as any).$queryRaw === "function"
        ) {
          await (tx as any)
            .$queryRaw`SELECT id FROM StockBalance WHERE productId = ${productId} AND warehouseId = ${warehouseId} FOR UPDATE`;
        }
        const existingBalance = await tx.stockBalance.findFirst({
          where: { productId, warehouseId },
        });
        const currentQty = existingBalance
          ? Number(existingBalance.quantity)
          : 0;

        let delta = 0;
        if (dto.adjustmentType === StockAdjustmentType.ADD) {
          delta = inputQty;
        } else if (dto.adjustmentType === StockAdjustmentType.SUBTRACT) {
          // No silent clamp to zero: removing more than is on hand is an error (audit STK-03)
          if (inputQty > currentQty + 0.00001) {
            throw new BadRequestException(
              `Cannot subtract ${inputQty}: only ${currentQty} in stock. Use a recount (SET) if the count is wrong.`,
            );
          }
          delta = -inputQty;
        } else if (dto.adjustmentType === StockAdjustmentType.SET) {
          delta = inputQty - currentQty;
        }
        delta = Number(delta.toFixed(4));

        await applyStockDelta(tx, {
          productId,
          warehouseId,
          delta,
          strict: dto.adjustmentType === StockAdjustmentType.SUBTRACT,
        });

        const txType =
          dto.adjustmentType === StockAdjustmentType.SUBTRACT
            ? "ADJUSTMENT_SUB"
            : dto.adjustmentType === StockAdjustmentType.ADD
              ? "ADJUSTMENT_ADD"
              : "ADJUSTMENT_SET";

        const refId = dto.reason || `ADJ-${Date.now()}`;

        const stockTx = await tx.stockTransaction.create({
          data: {
            productId,
            warehouseId,
            transactionType: txType,
            referenceId: refId,
            clientRequestId,
            userId: userId ?? null,
            reason: dto.reason || null,
            notes: dto.notes || null,
            unitId: product.baseUnitId,
            unitQuantity: Math.abs(delta),
            baseQuantity: delta,
            status: "ACTIVE",
          },
        });

        await tx.product.update({
          where: { id: productId },
          data: {
            version: { increment: 1 },
            updatedAt: new Date(),
          },
        });

        return {
          success: true,
          productId: product.id.toString(),
          productName: product.name,
          warehouseId,
          adjustmentType: dto.adjustmentType,
          previousStock: currentQty,
          delta,
          newStock: Number((currentQty + delta).toFixed(4)),
          transactionId: stockTx.id.toString(),
          referenceId: refId,
        };
      });
    } catch (err: any) {
      if (clientRequestId && err?.code === "P2002") {
        const dup = await duplicateResult();
        if (dup) return dup;
      }
      throw err;
    }
  }

  async getTransactions(query: {
    productId?: number | string;
    warehouseId?: number;
    transactionType?: string;
    limit?: number;
  }) {
    const whereClause: any = {
      status: "ACTIVE",
    };

    if (
      query.productId !== undefined &&
      query.productId !== null &&
      query.productId !== ""
    ) {
      try {
        whereClause.productId = BigInt(query.productId);
      } catch {
        return [];
      }
    }
    if (query.warehouseId) {
      whereClause.warehouseId = Number(query.warehouseId);
    }
    if (query.transactionType) {
      whereClause.transactionType = query.transactionType;
    }

    const limit = query.limit && query.limit > 0 ? Number(query.limit) : 100;

    const list = await this.prisma.stockTransaction.findMany({
      where: whereClause,
      include: {
        product: { select: { id: true, name: true, sku: true } },
        warehouse: { select: { id: true, name: true } },
        unit: { select: { id: true, name: true, shortName: true } },
      },
      orderBy: { createdAt: "desc" },
      take: limit,
    });

    return list.map((tx) => ({
      id: tx.id.toString(),
      productId: tx.productId.toString(),
      productName: tx.product?.name || "Product",
      sku: tx.product?.sku || "",
      warehouseId: tx.warehouseId,
      warehouseName: tx.warehouse?.name || "Warehouse",
      transactionType: tx.transactionType,
      referenceId: tx.referenceId,
      unitQuantity: Math.abs(Number(tx.unitQuantity)),
      baseQuantity: Number(tx.baseQuantity),
      unitName: tx.unit?.shortName || tx.unit?.name || "pcs",
      createdAt: tx.createdAt,
    }));
  }
}
