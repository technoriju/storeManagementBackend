import { Test, TestingModule } from "@nestjs/testing";
import { SalesService } from "./sales.service";
import { PrismaService } from "../../infrastructure/data-access/prisma/prisma.service";
import { NotFoundException } from "@nestjs/common";

describe("SalesService - Delete and Update Stock Adjustments", () => {
  let service: SalesService;

  const mockTx: any = {
    product: {
      findUnique: jest.fn(),
      update: jest.fn(),
    },
    productUnit: {
      findUnique: jest.fn(),
      create: jest.fn(),
    },
    sale: {
      update: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      // re-read inside the transaction after the row lock: same stored sale
      findFirst: (...args: any[]) => mockPrisma.sale.findFirst(...args),
    },
    saleReturn: {
      findMany: jest.fn().mockResolvedValue([]),
    },
    saleItem: {
      deleteMany: jest.fn(),
      createMany: jest.fn(),
      updateMany: jest.fn(),
    },
    salePayment: {
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn(),
      delete: jest.fn(),
      create: jest.fn(),
    },
    payment: {
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn(),
      delete: jest.fn(),
      update: jest.fn(),
      create: jest.fn(),
    },
    stockBalance: {
      findUnique: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      create: jest.fn(),
    },
    stockTransaction: {
      create: jest.fn(),
    },
  };

  const mockPrisma: any = {
    sale: {
      findFirst: jest.fn(),
      findMany: jest.fn(),
      update: jest.fn(),
    },
    saleReturn: {
      count: jest.fn().mockResolvedValue(0),
    },
    $transaction: jest.fn((cb) => cb(mockTx)),
  };

  beforeEach(async () => {
    jest.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SalesService,
        { provide: PrismaService, useValue: mockPrisma },
      ],
    }).compile();

    service = module.get<SalesService>(SalesService);
  });

  describe("remove (Delete Sale)", () => {
    it("should restore stock in StockBalance and record SALE_CANCELLED transaction when sale is deleted", async () => {
      const saleId = 100n;
      const existingSale = {
        id: saleId,
        warehouseId: 1,
        deletedAt: null,
        items: [
          {
            id: 1n,
            productId: 10n,
            quantity: 5,
            productUnit: { conversionFactor: 1, unitId: 1 },
          },
        ],
      };

      mockPrisma.sale.findFirst.mockResolvedValue(existingSale);
      mockTx.stockBalance.findUnique.mockResolvedValue({
        id: 50n,
        productId: 10n,
        warehouseId: 1,
        quantity: 15,
      });
      mockTx.sale.update.mockResolvedValue({
        ...existingSale,
        deletedAt: new Date(),
      });

      const result = await service.remove(saleId);

      expect(mockPrisma.sale.findFirst).toHaveBeenCalledWith({
        where: { id: saleId, deletedAt: null },
        include: {
          items: {
            where: { deletedAt: null },
            include: {
              productUnit: true,
            },
          },
        },
      });

      // Verifies stock balance is restored atomically (+5) instead of read-modify-write
      expect(mockTx.stockBalance.updateMany).toHaveBeenCalledWith({
        where: { productId: 10n, warehouseId: 1 },
        data: { quantity: { increment: 5 } },
      });

      // Verifies stock transaction recorded
      expect(mockTx.stockTransaction.create).toHaveBeenCalledWith({
        data: {
          productId: 10n,
          warehouseId: 1,
          transactionType: "SALE_CANCELLED",
          referenceId: `SALE-100`,
          unitId: 1,
          unitQuantity: 5,
          baseQuantity: 5,
        },
      });

      // Verifies soft deletion
      expect(mockTx.saleItem.updateMany).toHaveBeenCalledWith({
        where: { saleId },
        data: { deletedAt: expect.any(Date) },
      });
      expect(mockTx.salePayment.updateMany).toHaveBeenCalledWith({
        where: { saleId },
        data: { deletedAt: expect.any(Date) },
      });
      // the sale row is claimed (soft-deleted) atomically before stock is reversed
      expect(mockTx.sale.updateMany).toHaveBeenCalledWith({
        where: { id: saleId, deletedAt: null },
        data: { deletedAt: expect.any(Date) },
      });
    });

    it("should throw NotFoundException if sale does not exist", async () => {
      mockPrisma.sale.findFirst.mockResolvedValue(null);
      await expect(service.remove(999n)).rejects.toThrow(NotFoundException);
    });
  });

  describe("update (Edit Sale)", () => {
    it("should reverse old items and deduct new items stock when items are updated", async () => {
      const saleId = 100n;
      const existingSale = {
        id: saleId,
        warehouseId: 1,
        deletedAt: null,
        items: [
          {
            id: 1n,
            productId: 10n,
            quantity: 5,
            productUnit: { conversionFactor: 1, unitId: 1 },
          },
        ],
      };

      mockPrisma.sale.findFirst.mockResolvedValue(existingSale);
      mockTx.product.findUnique.mockResolvedValue({
        id: 10n,
        baseUnitId: 1,
        productUnits: [{ id: 2n, unitId: 1, conversionFactor: 1 }],
      });
      mockTx.productUnit.findUnique.mockResolvedValue({
        id: 2n,
        unitId: 1,
        conversionFactor: 1,
      });

      // Stock balance exists: 20
      mockTx.stockBalance.findUnique
        .mockResolvedValueOnce({
          id: 50n,
          productId: 10n,
          warehouseId: 1,
          quantity: 20,
        }) // for reverse: 20 + 5 = 25
        .mockResolvedValueOnce({
          id: 50n,
          productId: 10n,
          warehouseId: 1,
          quantity: 25,
        }); // for new: 25 - 8 = 17

      mockTx.sale.update.mockResolvedValue({ id: saleId, grandTotal: 800 });

      const updateDto: any = {
        subTotal: 800,
        taxTotal: 0,
        discountTotal: 0,
        grandTotal: 800,
        items: [
          {
            productId: "10",
            quantity: 8,
            unitPrice: 100,
            total: 800,
          },
        ],
      };

      await service.update(saleId, updateDto);

      // Verify reverse old stock: +5 (atomic increment)
      expect(mockTx.stockBalance.updateMany).toHaveBeenCalledWith({
        where: { productId: 10n, warehouseId: 1 },
        data: { quantity: { increment: 5 } },
      });

      // Verify deduct new stock: -8 (atomic decrement)
      expect(mockTx.stockBalance.updateMany).toHaveBeenCalledWith({
        where: { productId: 10n, warehouseId: 1 },
        data: { quantity: { increment: -8 } },
      });

      // Verify stock transaction recorded
      expect(mockTx.stockTransaction.create).toHaveBeenCalledWith({
        data: {
          productId: 10n,
          warehouseId: 1,
          transactionType: "SALE_UPDATE",
          referenceId: `SALE-100`,
          unitId: 1,
          unitQuantity: -8,
          baseQuantity: -8,
        },
      });

      expect(mockTx.stockTransaction.create).toHaveBeenCalledWith({
        data: {
          productId: 10n,
          warehouseId: 1,
          transactionType: "SALE_UPDATE_REVERSAL",
          referenceId: `SALE-100`,
          unitId: 1,
          unitQuantity: 5,
          baseQuantity: 5,
        },
      });

      // Verify sale items replaced
      expect(mockTx.saleItem.deleteMany).toHaveBeenCalledWith({
        where: { saleId },
      });
      expect(mockTx.saleItem.createMany).toHaveBeenCalled();
    });

    describe("bill number", () => {
      const stored = {
        id: 100n,
        invoiceNumber: "SL-1",
        customerId: null,
        warehouseId: 1,
        status: "Completed",
        subTotal: 100,
        grandTotal: 100,
        paid: 0,
        deletedAt: null,
        items: [],
      };

      it("saves a changed number", async () => {
        mockPrisma.sale.findFirst.mockImplementation(async ({ where }: any) =>
          where.invoiceNumber ? null : stored,
        );
        mockTx.sale.update.mockResolvedValue(stored);
        await service.update(100n, { invoiceNumber: "SL-2" } as any);
        expect(mockTx.sale.update).toHaveBeenCalledWith({
          where: { id: 100n },
          data: { invoiceNumber: "SL-2" },
        });
      });

      it("refuses a number that another sale has", async () => {
        mockPrisma.sale.findFirst.mockImplementation(async ({ where }: any) =>
          where.invoiceNumber ? { id: 101n } : stored,
        );
        await expect(
          service.update(100n, { invoiceNumber: "SL-2" } as any),
        ).rejects.toThrow(/already exists/);
        expect(mockTx.sale.update).not.toHaveBeenCalled();
      });
    });
  });

  describe("findAll & findOne (Product enrichment)", () => {
    const mockSaleWithProduct = {
      id: 10n,
      invoiceNumber: "INV-1001",
      deletedAt: null,
      items: [
        {
          id: 1n,
          productId: 18n,
          quantity: 2,
          unitPrice: 130,
          total: 260,
          product: {
            id: 18n,
            name: "250ML CONTANERhfhh",
            baseUnitId: 1,
            subUnitId: 2,
            brandId: 4,
            categoryId: 5,
            baseUnit: { id: 1, name: "Piece", shortName: "pcs" },
            subUnit: { id: 2, name: "Box", multiplier: 50 },
            brand: { id: 4, name: "PlasticCo" },
            category: { id: 5, name: "Containers" },
          },
        },
      ],
    };

    it("should enrich product with unitName, baseUnitName, brandName, subUnitName, and categoryName on findAll", async () => {
      mockPrisma.sale.findMany.mockResolvedValue([mockSaleWithProduct]);

      const result = await service.findAll();

      expect(result).toHaveLength(1);
      const product = result[0].items[0].product;
      expect(product.unitName).toBe("Piece");
      expect(product.baseUnitName).toBe("Piece");
      expect(product.brandName).toBe("PlasticCo");
      expect(product.subUnitName).toBe("Box");
      expect(product.categoryName).toBe("Containers");
    });

    it("should enrich product with unitName, baseUnitName, brandName, subUnitName on findOne", async () => {
      mockPrisma.sale.findFirst.mockResolvedValue(mockSaleWithProduct);

      const result = await service.findOne("INV-1001");

      const product = result.items[0].product;
      expect(product.unitName).toBe("Piece");
      expect(product.brandName).toBe("PlasticCo");
      expect(product.subUnitName).toBe("Box");
    });

    it("keeps the unit a line was saved in, whatever its price", async () => {
      const line = {
        productId: 10n,
        unitPrice: 12,
        unit: "Box",
        unitType: "base",
        conversionRate: 10,
        product: {
          id: 10n,
          baseUnit: { name: "Box" },
          subUnit: { name: "Pcs" },
          conversionRate: 10,
          wholesalePrice: 100,
        },
      };
      mockPrisma.sale.findFirst.mockResolvedValue({
        id: 1n,
        items: [{ ...line, baseQuantity: 1 }, line],
      });

      const result: any = await service.findOne(1n);
      expect(result.items[0].unitType).toBe("base");
      expect(result.items[0].unit).toBe("Box");
      // Rows saved before baseQuantity existed still get the unit from the price
      expect(result.items[1].unitType).toBe("sub");
    });
  });
});
