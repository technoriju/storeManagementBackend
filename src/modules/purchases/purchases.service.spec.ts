import { Test, TestingModule } from "@nestjs/testing";
import { PurchasesService } from "./purchases.service";
import { PrismaService } from "../../infrastructure/data-access/prisma/prisma.service";
import { NotFoundException } from "@nestjs/common";

describe("PurchasesService - Delete and Update Stock Adjustments", () => {
  let service: PurchasesService;

  const mockTx: any = {
    product: {
      findUnique: jest.fn(),
      update: jest.fn(),
    },
    productUnit: {
      findUnique: jest.fn(),
      create: jest.fn(),
    },
    purchase: {
      update: jest.fn(),
      create: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
    },
    purchaseReturn: {
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn(),
    },
    purchaseReturnItem: {
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn(),
    },
    purchaseItem: {
      deleteMany: jest.fn(),
      createMany: jest.fn(),
      updateMany: jest.fn(),
    },
    purchasePayment: {
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn(),
      delete: jest.fn(),
      deleteMany: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    payment: {
      updateMany: jest.fn(),
      delete: jest.fn(),
      update: jest.fn(),
      create: jest.fn(),
    },
    stockBalance: {
      findUnique: jest.fn(),
      update: jest.fn(),
      create: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findMany: jest.fn().mockResolvedValue([]),
    },
    stockTransaction: {
      create: jest.fn(),
    },
    warehouse: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
    },
    supplier: {
      findUnique: jest.fn(),
      update: jest.fn(),
    },
  };

  const mockPrisma: any = {
    purchase: {
      findFirst: jest.fn(),
      findMany: jest.fn(),
      update: jest.fn(),
    },
    purchaseReturn: {
      count: jest.fn().mockResolvedValue(0),
    },
    $transaction: jest.fn((cb) => cb(mockTx)),
  };

  beforeEach(async () => {
    jest.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PurchasesService,
        { provide: PrismaService, useValue: mockPrisma },
      ],
    }).compile();

    service = module.get<PurchasesService>(PurchasesService);
  });

  describe("remove (Delete Purchase)", () => {
    it("should deduct stock in StockBalance and record PURCHASE_CANCELLED transaction when purchase is deleted", async () => {
      const purchaseId = 200n;
      const existingPurchase = {
        id: purchaseId,
        warehouseId: 1,
        deletedAt: null,
        items: [
          {
            id: 1n,
            productId: 10n,
            quantity: 10,
            productUnit: { conversionFactor: 1, unitId: 1 },
          },
        ],
      };

      mockPrisma.purchase.findFirst.mockResolvedValue(existingPurchase);
      mockTx.stockBalance.findUnique.mockResolvedValue({
        id: 50n,
        productId: 10n,
        warehouseId: 1,
        quantity: 30,
      });
      mockTx.purchase.update.mockResolvedValue({
        ...existingPurchase,
        deletedAt: new Date(),
      });

      await service.remove(purchaseId);

      expect(mockPrisma.purchase.findFirst).toHaveBeenCalledWith({
        where: { id: purchaseId, deletedAt: null },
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

      // Verifies stock balance is deducted: 30 - 10 = 20
      expect(mockTx.stockBalance.updateMany).toHaveBeenCalledWith({
        where: { productId: 10n, warehouseId: 1 },
        data: { quantity: { increment: -10 } },
      });

      // Verifies stock transaction recorded
      expect(mockTx.stockTransaction.create).toHaveBeenCalledWith({
        data: {
          productId: 10n,
          warehouseId: 1,
          transactionType: "PURCHASE_CANCELLED",
          referenceId: `PURCHASE-200`,
          unitId: 1,
          unitQuantity: -10,
          baseQuantity: -10,
        },
      });

      // Verifies soft deletion
      expect(mockTx.purchaseItem.updateMany).toHaveBeenCalledWith({
        where: { purchaseId },
        data: { deletedAt: expect.any(Date) },
      });
      expect(mockTx.purchasePayment.updateMany).toHaveBeenCalledWith({
        where: { purchaseId },
        data: { deletedAt: expect.any(Date) },
      });
      // the purchase row is claimed (soft-deleted) atomically before stock is reversed
      expect(mockTx.purchase.updateMany).toHaveBeenCalledWith({
        where: { id: purchaseId, deletedAt: null },
        data: { deletedAt: expect.any(Date) },
      });
    });

    it("should throw NotFoundException if purchase does not exist", async () => {
      mockPrisma.purchase.findFirst.mockResolvedValue(null);
      await expect(service.remove(999n)).rejects.toThrow(NotFoundException);
    });
  });

  describe("update (Edit Purchase)", () => {
    it("should reverse old items and add new items stock when items are updated", async () => {
      const purchaseId = 200n;
      const existingPurchase = {
        id: purchaseId,
        warehouseId: 1,
        deletedAt: null,
        items: [
          {
            id: 1n,
            productId: 10n,
            quantity: 10,
            productUnit: { conversionFactor: 1, unitId: 1 },
          },
        ],
      };

      mockPrisma.purchase.findFirst.mockResolvedValue(existingPurchase);
      // re-read inside the transaction after the row lock
      mockTx.purchase.findFirst.mockResolvedValueOnce(existingPurchase);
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

      // Stock balance exists: 50
      mockTx.stockBalance.findUnique
        .mockResolvedValueOnce({
          id: 50n,
          productId: 10n,
          warehouseId: 1,
          quantity: 50,
        }) // for reverse: 50 - 10 = 40
        .mockResolvedValueOnce({
          id: 50n,
          productId: 10n,
          warehouseId: 1,
          quantity: 40,
        }); // for new: 40 + 15 = 55

      mockTx.purchase.update.mockResolvedValue({
        id: purchaseId,
        grandTotal: 1500,
      });

      const updateDto: any = {
        subTotal: 1500,
        taxTotal: 0,
        discountTotal: 0,
        grandTotal: 1500,
        items: [
          {
            productId: "10",
            quantity: 15,
            unitPrice: 100,
            total: 1500,
          },
        ],
      };

      await service.update(purchaseId, updateDto);

      // Verify reverse old stock: 50 - 10 = 40
      expect(mockTx.stockBalance.updateMany).toHaveBeenCalledWith({
        where: { productId: 10n, warehouseId: 1 },
        data: { quantity: { increment: -10 } },
      });

      // Verify add new stock: 40 + 15 = 55
      expect(mockTx.stockBalance.updateMany).toHaveBeenCalledWith({
        where: { productId: 10n, warehouseId: 1 },
        data: { quantity: { increment: 15 } },
      });

      // Verify stock transaction recorded
      expect(mockTx.stockTransaction.create).toHaveBeenCalledWith({
        data: {
          productId: 10n,
          warehouseId: 1,
          transactionType: "PURCHASE_UPDATE",
          referenceId: `PURCHASE-200`,
          unitId: 1,
          unitQuantity: 15,
          baseQuantity: 15,
        },
      });

      // Verify purchase items replaced
      expect(mockTx.purchaseItem.deleteMany).toHaveBeenCalledWith({
        where: { purchaseId },
      });
      expect(mockTx.purchaseItem.createMany).toHaveBeenCalled();
    });

    const billWithPayment = (ref: string) => {
      const bill = {
        id: 201n,
        invoiceNumber: "PB-1",
        warehouseId: 1,
        grandTotal: 500,
        paid: 150,
        deletedAt: null,
        items: [],
      };
      mockPrisma.purchase.findFirst.mockResolvedValue(bill);
      mockTx.purchase.findFirst.mockResolvedValueOnce(bill);
      mockTx.purchasePayment.findMany.mockResolvedValue([
        {
          id: 7n,
          paymentId: 70n,
          allocatedAmount: 150,
          payment: { id: 70n, amount: 150, referenceNumber: ref },
        },
      ]);
      mockTx.purchase.update.mockResolvedValue({ id: 201n });
    };

    it("rejects lowering 'paid' below payments made elsewhere and changes nothing", async () => {
      billWithPayment("PAY-SCREEN");
      await expect(service.update(201n, { paid: 50 } as any)).rejects.toThrow(
        /already paid on this bill/,
      );
      expect(mockTx.payment.update).not.toHaveBeenCalled();
      expect(mockTx.purchase.update).not.toHaveBeenCalled();
    });

    it("renaming the bill carries its own payment to the new bill number", async () => {
      billWithPayment("PB-1");
      await service.update(201n, { invoiceNumber: "PB-2" } as any);
      expect(mockTx.payment.updateMany).toHaveBeenCalledWith({
        where: { id: { in: [70n] }, deletedAt: null },
        data: { referenceNumber: "PB-2", purchaseId: 201n },
      });
    });
  });

  it("an edit of a deleted bill never lands on last year's bill with the same number", async () => {
    // Bill 9 is deleted; bill 4 of last year has the number the edit sends
    mockPrisma.purchase.findFirst.mockImplementation(async ({ where }: any) =>
      where.deletedAt !== null
        ? { id: 9n }
        : where.invoiceNumber === "PB-7"
          ? { id: 4n, items: [] }
          : null,
    );
    await expect(
      service.update("9", { invoiceNumber: "PB-7" } as any),
    ).rejects.toThrow("Purchase not found");
    mockPrisma.purchase.findFirst.mockReset();
  });

  describe("remove with active returns", () => {
    it("should deduct only net remaining quantity from stock if some items were already returned", async () => {
      const purchaseId = 300n;
      const existingPurchase = {
        id: purchaseId,
        warehouseId: 1,
        deletedAt: null,
        items: [
          {
            id: 1n,
            productId: 10n,
            quantity: 10,
            productUnit: { conversionFactor: 1, unitId: 1 },
          },
        ],
        returns: [
          {
            id: 1n,
            purchaseId,
            items: [
              {
                id: 11n,
                productId: 10n,
                quantity: 4,
                productUnit: { conversionFactor: 1, unitId: 1 },
              },
            ],
          },
        ],
      };

      mockPrisma.purchase.findFirst.mockResolvedValue(existingPurchase);
      mockTx.purchaseReturnItem.findMany.mockResolvedValueOnce([
        { id: 11n, productId: 10n, quantity: 4, productUnitId: null },
      ]);
      mockTx.stockBalance.findUnique.mockResolvedValue({
        id: 50n,
        productId: 10n,
        warehouseId: 1,
        quantity: 26, // 30 originally - 4 returned = 26
      });
      mockTx.purchase.update.mockResolvedValue({
        ...existingPurchase,
        deletedAt: new Date(),
      });

      await service.remove(purchaseId);

      // Only net 6 (10 - 4 returned) should be deducted from stock: 26 - 6 = 20
      expect(mockTx.stockBalance.updateMany).toHaveBeenCalledWith({
        where: { productId: 10n, warehouseId: 1 },
        data: { quantity: { increment: -6 } },
      });

      expect(mockTx.stockTransaction.create).toHaveBeenCalledWith({
        data: {
          productId: 10n,
          warehouseId: 1,
          transactionType: "PURCHASE_CANCELLED",
          referenceId: `PURCHASE-300`,
          unitId: 1,
          unitQuantity: -10,
          baseQuantity: -6,
        },
      });
    });
  });

  describe("stock on create depends on status (BUG-05)", () => {
    const arrange = (status: string) => {
      mockTx.product.findUnique.mockResolvedValue({
        id: 10n,
        baseUnitId: 1,
        productUnits: [{ id: 1n, unitId: 1, conversionFactor: 1 }],
      });
      mockTx.productUnit.findUnique.mockResolvedValue({
        id: 1n,
        unitId: 1,
        conversionFactor: 1,
      });
      mockTx.warehouse.findUnique.mockResolvedValue({ id: 1 });
      mockTx.purchase.create.mockResolvedValue({
        id: 401n,
        invoiceNumber: "PUR-401",
        status,
        grandTotal: 100,
        items: [],
      });
      mockPrisma.purchase.findFirst.mockResolvedValue(null);
    };
    const dto = (status: string): any => ({
      warehouseId: 1,
      purchaseDate: new Date().toISOString(),
      status,
      subTotal: 100,
      taxTotal: 0,
      discountTotal: 0,
      grandTotal: 100,
      paid: 0,
      items: [{ productId: "10", quantity: 5, unitPrice: 20, total: 100 }],
    });

    it("a Pending purchase does not add stock", async () => {
      arrange("Pending");
      await service.create(dto("Pending")).catch(() => undefined);
      expect(mockTx.stockBalance.updateMany).not.toHaveBeenCalled();
    });

    it("a Received purchase adds stock once, atomically", async () => {
      arrange("Received");
      await service.create(dto("Received")).catch(() => undefined);
      expect(mockTx.stockBalance.updateMany).toHaveBeenCalledTimes(1);
      expect(mockTx.stockBalance.updateMany).toHaveBeenCalledWith({
        where: { productId: 10n, warehouseId: 1 },
        data: { quantity: { increment: 5 } },
      });
    });
  });

  describe("create with supplier balance adjustment", () => {
    it("should create payment with type receive when previous due is higher than existing balance", async () => {
      mockTx.product.findUnique.mockResolvedValue({
        id: 10n,
        baseUnitId: 1,
        productUnits: [{ id: 1n, unitId: 1, conversionFactor: 1 }],
      });
      mockTx.productUnit.findUnique.mockResolvedValue({
        id: 1n,
        unitId: 1,
        conversionFactor: 1,
      });
      mockTx.warehouse.findUnique.mockResolvedValue({ id: 1 });
      mockTx.supplier = {
        findUnique: jest
          .fn()
          .mockResolvedValue({ id: 5, outstandingBalance: 100 }),
        update: jest.fn(),
      };
      mockTx.purchase.create.mockResolvedValue({
        id: 400n,
        invoiceNumber: "PUR-400",
        grandTotal: 1000,
        supplierId: 5,
      });
      mockTx.stockBalance.findUnique.mockResolvedValue({
        id: 50n,
        quantity: 10,
      });
      mockTx.payment.create.mockResolvedValue({ id: 101n, amount: 50 });

      // Mock supplier for ledger recalculation
      mockTx.supplier.findUnique.mockResolvedValue({
        id: 5,
        outstandingBalance: 100,
        payments: [],
        purchases: [],
      });

      mockPrisma.purchase.findFirst.mockResolvedValue({
        id: 400n,
        invoiceNumber: "PUR-400",
        grandTotal: 1000,
        supplierId: 5,
      });

      const createDto: any = {
        supplierId: 5,
        warehouseId: 1,
        purchaseDate: new Date().toISOString(),
        subTotal: 1000,
        taxTotal: 0,
        discountTotal: 0,
        grandTotal: 1000,
        paid: 0,
        showPreviousBalance: true,
        previousDue: 150, // 150 - 100 = +50 delta
        balanceAdjustment: 50, // adjustments must be explicit (audit SAL-02)
        advancePayment: 0,
        items: [
          {
            productId: "10",
            quantity: 5,
            unitPrice: 200,
            total: 1000,
          },
        ],
      };

      await service.create(createDto);

      // Verify payment was created with type 'receive' to increase running balance
      expect(mockTx.payment.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          amount: 50,
          paymentMethod: "adjustment",
          type: "receive",
          supplierId: 5,
        }),
      });
    });

    it("should create payment with type pay when previous due is lower than existing balance", async () => {
      mockTx.product.findUnique.mockResolvedValue({
        id: 10n,
        baseUnitId: 1,
        productUnits: [{ id: 1n, unitId: 1, conversionFactor: 1 }],
      });
      mockTx.productUnit.findUnique.mockResolvedValue({
        id: 1n,
        unitId: 1,
        conversionFactor: 1,
      });
      mockTx.warehouse.findUnique.mockResolvedValue({ id: 1 });
      mockTx.supplier = {
        findUnique: jest
          .fn()
          .mockResolvedValue({ id: 5, outstandingBalance: 100 }),
        update: jest.fn(),
      };
      mockTx.purchase.create.mockResolvedValue({
        id: 401n,
        invoiceNumber: "PUR-401",
        grandTotal: 1000,
        supplierId: 5,
      });
      mockTx.stockBalance.findUnique.mockResolvedValue({
        id: 50n,
        quantity: 10,
      });
      mockTx.payment.create.mockResolvedValue({ id: 102n, amount: 40 });

      mockTx.supplier.findUnique.mockResolvedValue({
        id: 5,
        outstandingBalance: 100,
        payments: [],
        purchases: [],
      });

      mockPrisma.purchase.findFirst.mockResolvedValue({
        id: 401n,
        invoiceNumber: "PUR-401",
        grandTotal: 1000,
        supplierId: 5,
      });

      const createDto: any = {
        supplierId: 5,
        warehouseId: 1,
        purchaseDate: new Date().toISOString(),
        subTotal: 1000,
        taxTotal: 0,
        discountTotal: 0,
        grandTotal: 1000,
        paid: 0,
        showPreviousBalance: true,
        previousDue: 60, // 60 - 100 = -40 delta
        balanceAdjustment: -40,
        advancePayment: 0,
        items: [
          {
            productId: "10",
            quantity: 5,
            unitPrice: 200,
            total: 1000,
          },
        ],
      };

      await service.create(createDto);

      // Verify payment was created with type 'pay' to decrease running balance
      expect(mockTx.payment.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          amount: 40,
          paymentMethod: "adjustment",
          type: "pay",
          supplierId: 5,
        }),
      });
    });
  });

  describe("Phase 1: Idempotency & Duplicate Prevention", () => {
    it("should return existing purchase and skip writes when clientRequestId already exists", async () => {
      const existingPurchase = {
        id: 501n,
        invoiceNumber: "PUR-501",
        clientRequestId: "req_duplicate_test_1",
        grandTotal: 1000,
        supplierId: 5,
        items: [],
      };

      mockPrisma.purchase.findFirst.mockResolvedValue(existingPurchase);

      const createDto: any = {
        supplierId: 5,
        warehouseId: 1,
        purchaseDate: new Date().toISOString(),
        subTotal: 1000,
        taxTotal: 0,
        discountTotal: 0,
        grandTotal: 1000,
        paid: 0,
        clientRequestId: "req_duplicate_test_1",
        items: [
          {
            productId: "10",
            quantity: 5,
            unitPrice: 200,
            total: 1000,
          },
        ],
      };

      const result = await service.create(createDto);

      expect(mockPrisma.purchase.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            clientRequestId: "req_duplicate_test_1",
            deletedAt: null,
          }),
        }),
      );
      // Ensure $transaction was skipped completely
      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
      expect(result).toBeDefined();
    });

    it("should handle race condition unique constraint error (P2002) and return existing purchase", async () => {
      // First check returns null (simulating concurrent window)
      mockPrisma.purchase.findFirst.mockResolvedValueOnce(null);

      // Transaction throws P2002 unique constraint error
      const p2002Error: any = new Error(
        "Unique constraint failed on the fields: (`clientRequestId`)",
      );
      p2002Error.code = "P2002";
      mockPrisma.$transaction.mockRejectedValueOnce(p2002Error);

      const existingPurchase = {
        id: 502n,
        invoiceNumber: "PUR-502",
        clientRequestId: "req_duplicate_race_1",
        grandTotal: 500,
        supplierId: 5,
        items: [],
      };
      // Check in catch block and subsequent findOne return the existing purchase
      mockPrisma.purchase.findFirst.mockResolvedValue(existingPurchase);

      const createDto: any = {
        supplierId: 5,
        warehouseId: 1,
        purchaseDate: new Date().toISOString(),
        subTotal: 500,
        taxTotal: 0,
        discountTotal: 0,
        grandTotal: 500,
        paid: 0,
        clientRequestId: "req_duplicate_race_1",
        items: [
          {
            productId: "10",
            quantity: 1,
            unitPrice: 500,
            total: 500,
          },
        ],
      };

      const result = await service.create(createDto);

      expect(mockPrisma.purchase.findFirst).toHaveBeenCalledTimes(3);
      expect(result).toBeDefined();
    });

    it("should pass clientRequestId to tx.purchase.create and create only one purchase on retry 3 times", async () => {
      mockTx.product.findUnique.mockResolvedValue({
        id: 10n,
        baseUnitId: 1,
        productUnits: [{ id: 1n, unitId: 1, conversionFactor: 1 }],
      });
      mockTx.productUnit.findUnique.mockResolvedValue({
        id: 1n,
        unitId: 1,
        conversionFactor: 1,
      });
      mockTx.warehouse.findUnique.mockResolvedValue({ id: 1 });
      mockTx.supplier = {
        findUnique: jest.fn().mockResolvedValue({
          id: 5,
          outstandingBalance: 0,
          payments: [],
          purchases: [],
        }),
        update: jest.fn(),
      };
      mockTx.stockBalance.findUnique.mockResolvedValue({
        id: 50n,
        quantity: 10,
      });
      mockTx.payment.create.mockResolvedValue({ id: 101n, amount: 0 });

      const createdPurchase = {
        id: 503n,
        invoiceNumber: "PUR-503",
        clientRequestId: "req_retry_3_times",
        grandTotal: 1000,
        supplierId: 5,
        items: [],
      };
      mockTx.purchase.create.mockResolvedValue(createdPurchase);

      const createDto: any = {
        supplierId: 5,
        warehouseId: 1,
        purchaseDate: new Date().toISOString(),
        subTotal: 1000,
        taxTotal: 0,
        discountTotal: 0,
        grandTotal: 1000,
        paid: 0,
        clientRequestId: "req_retry_3_times",
        items: [
          {
            productId: "10",
            quantity: 5,
            unitPrice: 200,
            total: 1000,
          },
        ],
      };

      // 1st call: not existing yet, creates
      mockPrisma.purchase.findFirst.mockResolvedValueOnce(null);
      // findOne lookup inside create
      mockPrisma.purchase.findFirst.mockResolvedValueOnce(createdPurchase);
      await service.create(createDto);

      expect(mockTx.purchase.create).toHaveBeenCalledTimes(1);
      expect(mockTx.purchase.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            clientRequestId: "req_retry_3_times",
          }),
        }),
      );

      // Subsequent calls return existingPurchase for both clientRequestId check and findOne
      mockPrisma.purchase.findFirst.mockResolvedValue(createdPurchase);

      // 2nd call: already exists
      await service.create(createDto);

      // 3rd call: already exists
      await service.create(createDto);

      // Verify tx.purchase.create was called ONLY ONCE across all 3 calls!
      expect(mockTx.purchase.create).toHaveBeenCalledTimes(1);
    });
  });
});
