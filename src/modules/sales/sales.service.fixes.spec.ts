import { Test } from "@nestjs/testing";
import { BadRequestException, ConflictException } from "@nestjs/common";
import { SalesService } from "./sales.service";
import { PrismaService } from "../../infrastructure/data-access/prisma/prisma.service";

describe("SalesService - audit regression tests", () => {
  let service: SalesService;
  let tx: any;
  let prisma: any;

  const mkTx = (): any => ({
    product: { findUnique: jest.fn(), update: jest.fn() },
    productUnit: {
      findUnique: jest.fn(),
      create: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
    },
    warehouse: {
      findUnique: jest.fn().mockResolvedValue({ id: 1 }),
      findFirst: jest.fn().mockResolvedValue({ id: 1 }),
    },
    branch: { findUnique: jest.fn() },
    customer: {
      findUnique: jest.fn().mockResolvedValue({ id: 5, outstandingBalance: 0 }),
      update: jest.fn(),
    },
    sale: {
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      // re-read inside the transaction after the row lock: same stored sale
      findFirst: (...args: any[]) => prisma.sale.findFirst(...args),
    },
    saleReturn: { findMany: jest.fn().mockResolvedValue([]) },
    saleItem: {
      updateMany: jest.fn(),
      deleteMany: jest.fn(),
      createMany: jest.fn(),
    },
    saleReturnItem: { findMany: jest.fn().mockResolvedValue([]) },
    salePayment: {
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn(),
      deleteMany: jest.fn(),
      delete: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    payment: {
      updateMany: jest.fn(),
      update: jest.fn().mockResolvedValue({}),
      create: jest.fn().mockResolvedValue({ id: 50n }),
      findMany: jest.fn().mockResolvedValue([]),
    },
    stockBalance: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      create: jest.fn(),
    },
    stockTransaction: { create: jest.fn() },
  });

  beforeEach(async () => {
    tx = mkTx();
    prisma = {
      sale: { findFirst: jest.fn(), findMany: jest.fn(), update: jest.fn() },
      saleReturn: { count: jest.fn().mockResolvedValue(0) },
      $transaction: jest.fn((cb: any) => cb(tx)),
    };
    const mod = await Test.createTestingModule({
      providers: [SalesService, { provide: PrismaService, useValue: prisma }],
    }).compile();
    service = mod.get(SalesService);
    delete process.env.STRICT_STOCK;
  });

  const pu = { id: 2n, unitId: 1, conversionFactor: 1 };
  const arrangeProduct = () => {
    tx.product.findUnique.mockResolvedValue({
      id: 10n,
      baseUnitId: 1,
      productUnits: [pu],
    });
    tx.productUnit.findUnique.mockResolvedValue(pu);
  };
  const createDto = (status: string, extra: any = {}): any => ({
    invoiceNumber: "INV-1",
    saleDate: "2026-12-05",
    status,
    subTotal: 100,
    taxTotal: 0,
    discountTotal: 0,
    grandTotal: 100,
    paid: 0,
    due: 100,
    items: [{ productId: "10", quantity: 4, unitPrice: 25, total: 100 }],
    ...extra,
  });

  describe("create", () => {
    it("BUG-05: a Pending sale does NOT deduct stock", async () => {
      arrangeProduct();
      tx.sale.create.mockResolvedValue({
        id: 1n,
        status: "Pending",
        items: [],
      });
      await service.create(createDto("Pending"));
      expect(tx.stockBalance.updateMany).not.toHaveBeenCalled();
      expect(tx.stockTransaction.create).not.toHaveBeenCalled();
    });

    it("a Completed sale deducts stock exactly once, atomically", async () => {
      arrangeProduct();
      tx.sale.create.mockResolvedValue({
        id: 1n,
        status: "Completed",
        items: [],
      });
      await service.create(createDto("Completed"));
      expect(tx.stockBalance.updateMany).toHaveBeenCalledTimes(1);
      expect(tx.stockBalance.updateMany).toHaveBeenCalledWith({
        where: { productId: 10n, warehouseId: 1 },
        data: { quantity: { increment: -4 } },
      });
    });

    it("BUG-06: with STRICT_STOCK=true an oversell is rejected with 409", async () => {
      process.env.STRICT_STOCK = "true";
      arrangeProduct();
      tx.sale.create.mockResolvedValue({
        id: 1n,
        status: "Completed",
        items: [],
      });
      tx.stockBalance.updateMany.mockResolvedValue({ count: 0 });
      await expect(
        service.create(createDto("Completed")),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it("BUG-15: a retried request with the same clientRequestId returns the existing sale and creates nothing", async () => {
      prisma.sale.findFirst.mockResolvedValue({
        id: 1n,
        invoiceNumber: "INV-1",
        clientRequestId: "abc",
        items: [],
      });
      await service.create(createDto("Completed", { clientRequestId: "abc" }));
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(tx.sale.create).not.toHaveBeenCalled();
    });

    it("BUG-10: negative amounts and empty item lists are rejected", async () => {
      await expect(
        service.create(createDto("Completed", { paid: -5 })),
      ).rejects.toThrow(/negative/);
      await expect(
        service.create(createDto("Completed", { items: [] })),
      ).rejects.toThrow(/at least one item/);
      await expect(
        service.create(
          createDto("Completed", {
            items: [{ productId: "10", quantity: 0, unitPrice: 1, total: 0 }],
          }),
        ),
      ).rejects.toThrow(/greater than zero/);
    });

    it("paid greater than grandTotal is still accepted (POS sends previous-due payments in 'paid')", async () => {
      arrangeProduct();
      tx.sale.create.mockResolvedValue({
        id: 1n,
        status: "Completed",
        items: [],
      });
      await expect(
        service.create(createDto("Completed", { paid: 250, due: 0 })),
      ).resolves.toBeDefined();
    });

    describe("SAL-04: stock is counted in the base unit", () => {
      const boxOf12 = () =>
        tx.product.findUnique.mockResolvedValue({
          id: 10n,
          baseUnitId: 1,
          subUnitId: 2,
          conversionRate: 12,
          productUnits: [
            { id: 2n, unitId: 1, conversionFactor: 1 },
            { id: 3n, unitId: 2, conversionFactor: 0.0833 },
          ],
        });

      it("a Box line (unitType base) deducts the quantity itself (Boxes) and stores it on the line", async () => {
        boxOf12();
        tx.sale.create.mockResolvedValue({
          id: 1n,
          status: "Completed",
          items: [],
        });
        await service.create(
          createDto("Completed", {
            subTotal: 200,
            grandTotal: 200,
            items: [
              {
                productId: "10",
                quantity: 2,
                unitPrice: 100,
                total: 200,
                unitType: "base",
                conversionRate: 99,
              },
            ],
          }),
        );
        expect(tx.stockBalance.updateMany).toHaveBeenCalledWith({
          where: { productId: 10n, warehouseId: 1 },
          data: { quantity: { increment: -2 } },
        });
        const line = tx.sale.create.mock.calls[0][0].data.items.create[0];
        expect(line).toMatchObject({
          baseQuantity: 2,
          unitType: "base",
          conversionRate: 12,
        });
      });

      it("a Packet line (unitType sub) deducts quantity / conversionRate Boxes", async () => {
        boxOf12();
        tx.sale.create.mockResolvedValue({
          id: 1n,
          status: "Completed",
          items: [],
        });
        await service.create(
          createDto("Completed", {
            subTotal: 60,
            grandTotal: 60,
            items: [
              {
                productId: "10",
                quantity: 6,
                unitPrice: 10,
                total: 60,
                unitType: "sub",
              },
            ],
          }),
        );
        expect(tx.stockBalance.updateMany).toHaveBeenCalledWith({
          where: { productId: 10n, warehouseId: 1 },
          data: { quantity: { increment: -0.5 } },
        });
      });
    });

    describe("SAL-01/03/05: server-side money and reference checks", () => {
      it("rejects a line total that does not match quantity x price", async () => {
        arrangeProduct();
        await expect(
          service.create(
            createDto("Completed", {
              items: [
                { productId: "10", quantity: 4, unitPrice: 25, total: 10 },
              ],
            }),
          ),
        ).rejects.toThrow(/does not match/);
        expect(prisma.$transaction).not.toHaveBeenCalled();
      });

      it("rejects a grandTotal that does not match the lines", async () => {
        arrangeProduct();
        await expect(
          service.create(createDto("Completed", { grandTotal: 50 })),
        ).rejects.toThrow(/grandTotal/);
      });

      it("derives due and paymentStatus instead of trusting the client", async () => {
        arrangeProduct();
        tx.sale.create.mockResolvedValue({
          id: 1n,
          status: "Completed",
          items: [],
        });
        await service.create(
          createDto("Completed", { paid: 40, due: 0, paymentStatus: "Paid" }),
        );
        expect(tx.sale.create.mock.calls[0][0].data).toMatchObject({
          paid: 40,
          due: 60,
          paymentStatus: "Partial",
        });
      });

      it("rejects an unknown customer instead of turning the sale into walk-in", async () => {
        arrangeProduct();
        tx.customer.findUnique.mockResolvedValue(null);
        await expect(
          service.create(createDto("Completed", { customerId: 999 })),
        ).rejects.toThrow(/Customer 999 not found/);
      });

      it("rejects an unknown status", async () => {
        await expect(service.create(createDto("Complete"))).rejects.toThrow(
          /Invalid sale status/,
        );
      });
    });

    describe("SAL-02: customer balance adjustment needs permission", () => {
      const cashier = { permissions: ["pos:create"] };
      const manager = { permissions: ["customers:adjust_balance"] };
      const withPrev = (extra: any = {}) =>
        createDto("Completed", {
          customerId: 5,
          showPreviousBalance: true,
          previousDue: 500,
          advancePayment: 0,
          ...extra,
        });

      beforeEach(() => {
        arrangeProduct();
        tx.customer.findUnique.mockResolvedValue({
          id: 5,
          outstandingBalance: 200,
        });
        tx.sale.create.mockResolvedValue({
          id: 1n,
          invoiceNumber: "INV-1",
          status: "Completed",
          items: [],
        });
      });

      it("rejects an adjustment from a user without the permission and writes nothing", async () => {
        await expect(
          service.create(withPrev({ balanceAdjustment: 300 }), cashier),
        ).rejects.toThrow(/customers:adjust_balance/);
        expect(tx.sale.create).not.toHaveBeenCalled();
        expect(tx.payment.create).not.toHaveBeenCalled();
      });

      it("a stale previous due without balanceAdjustment is not an adjustment (POS offline case)", async () => {
        await expect(
          service.create(withPrev(), cashier),
        ).resolves.toBeDefined();
        expect(tx.sale.create).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ previousDue: 200 }),
          }),
        );
      });

      it("allows the adjustment for a user with customers:manage", async () => {
        await service.create(withPrev({ balanceAdjustment: 300 }), manager);
        expect(tx.payment.create).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              paymentMethod: "adjustment",
              amount: 300,
            }),
          }),
        );
      });

      it("with no adjustment, stores the real previous balance instead of a stale client figure", async () => {
        await service.create(withPrev({ balanceAdjustment: 0 }), cashier);
        expect(tx.sale.create).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ previousDue: 200 }),
          }),
        );
        expect(tx.payment.create).not.toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ paymentMethod: "adjustment" }),
          }),
        );
      });
    });
  });

  describe("update", () => {
    const existing = (status: string) => ({
      id: 1n,
      invoiceNumber: "INV-1",
      status,
      warehouseId: 1,
      customerId: null,
      items: [{ productId: 10n, quantity: 5, productUnit: pu }],
    });

    it("BUG-05: Completed -> Cancelled (no items sent) puts the stock back", async () => {
      prisma.sale.findFirst.mockResolvedValue(existing("Completed"));
      tx.sale.update.mockResolvedValue({ id: 1n, items: [] });
      await service.update(1n, { status: "Cancelled" } as any);
      expect(tx.stockBalance.updateMany).toHaveBeenCalledWith({
        where: { productId: 10n, warehouseId: 1 },
        data: { quantity: { increment: 5 } },
      });
    });

    it("BUG-05: Pending -> Completed (no items sent) deducts stock once", async () => {
      prisma.sale.findFirst.mockResolvedValue(existing("Pending"));
      tx.sale.update.mockResolvedValue({ id: 1n, items: [] });
      await service.update(1n, { status: "Completed" } as any);
      expect(tx.stockBalance.updateMany).toHaveBeenCalledTimes(1);
      expect(tx.stockBalance.updateMany).toHaveBeenCalledWith({
        where: { productId: 10n, warehouseId: 1 },
        data: { quantity: { increment: -5 } },
      });
    });

    it("BUG-05: Pending -> Completed WITH items deducts once (no double deduction)", async () => {
      arrangeProduct();
      prisma.sale.findFirst.mockResolvedValue(existing("Pending"));
      tx.sale.update.mockResolvedValue({ id: 1n, items: [] });
      await service.update(1n, {
        status: "Completed",
        subTotal: 50,
        taxTotal: 0,
        discountTotal: 0,
        grandTotal: 50,
        items: [{ productId: "10", quantity: 5, unitPrice: 10, total: 50 }],
      } as any);
      const calls = tx.stockBalance.updateMany.mock.calls.map(
        (c: any) => c[0].data.quantity.increment,
      );
      expect(calls).toEqual([-5]);
    });

    it("BUG-01: editing 'paid' never modifies/deletes an advance payment that was applied to the sale", async () => {
      prisma.sale.findFirst.mockResolvedValue(existing("Completed"));
      tx.sale.update.mockResolvedValue({ id: 1n, items: [] });
      tx.salePayment.findMany.mockResolvedValue([
        {
          id: 1n,
          paymentId: 100n,
          payment: { id: 100n, amount: 200, referenceNumber: "OLD-ADV" },
        }, // old advance
        {
          id: 2n,
          paymentId: 101n,
          payment: { id: 101n, amount: 50, referenceNumber: "INV-1" },
        }, // receipt taken with sale
      ]);
      await service.update(1n, { paid: 300 } as any);
      // fresh receipt becomes 300 - 200 (advance) = 100; advance payment (id 100) untouched
      expect(tx.payment.update).toHaveBeenCalledTimes(1);
      expect(tx.payment.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 101n },
          data: expect.objectContaining({ amount: 100 }),
        }),
      );
      expect(tx.salePayment.delete).not.toHaveBeenCalledWith({
        where: { id: 1n },
      });
    });

    it("rejects lowering 'paid' below payments received elsewhere and changes nothing", async () => {
      prisma.sale.findFirst.mockResolvedValue(existing("Completed"));
      tx.salePayment.findMany.mockResolvedValue([
        {
          id: 1n,
          paymentId: 100n,
          allocatedAmount: 200,
          payment: { id: 100n, amount: 200, referenceNumber: "RCPT-9" },
        },
      ]);
      await expect(
        service.update(1n, { paid: 100 } as any),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(tx.payment.update).not.toHaveBeenCalled();
      expect(tx.sale.update).not.toHaveBeenCalled();
    });

    it("paymentAmount without paid also sets the sale's paid / due", async () => {
      prisma.sale.findFirst.mockResolvedValue({
        ...existing("Completed"),
        grandTotal: 500,
        paid: 0,
      });
      tx.sale.update.mockResolvedValue({ id: 1n, items: [] });
      await service.update(1n, { paymentAmount: 150 } as any);
      expect(tx.payment.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ amount: 150 }),
        }),
      );
      expect(tx.sale.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            paid: 150,
            due: 350,
            paymentStatus: "Partial",
          }),
        }),
      );
    });
  });

  describe("remove", () => {
    const sale = (status = "Completed") => ({
      id: 1n,
      invoiceNumber: "INV-1",
      status,
      warehouseId: 1,
      customerId: 5,
      deletedAt: null,
      items: [{ productId: 10n, quantity: 5, productUnit: pu }],
    });

    it("BUG-08: restocks only the quantity not already returned (sold 5, returned 2 => +3)", async () => {
      prisma.sale.findFirst.mockResolvedValue(sale());
      tx.saleReturnItem.findMany.mockResolvedValue([
        { productId: 10n, productUnitId: null, quantity: 2 },
      ]);
      await service.remove(1n);
      expect(tx.stockBalance.updateMany).toHaveBeenCalledWith({
        where: { productId: 10n, warehouseId: 1 },
        data: { quantity: { increment: 3 } },
      });
    });

    it("deleting a sale also deletes its returns and the cash refunds paid for them", async () => {
      prisma.sale.findFirst.mockResolvedValue(sale());
      tx.saleReturn.findMany.mockResolvedValue([
        { id: 7n, returnNumber: "SRT-1" },
      ]);
      tx.saleReturn.updateMany = jest.fn();
      tx.saleReturnItem.updateMany = jest.fn();
      tx.bankAccount = { update: jest.fn() };
      tx.payment.findMany.mockImplementation((a: any) =>
        Promise.resolve(
          a.where.referenceNumber
            ? [{ id: 300n, amount: 80, type: "pay", bankAccountId: 2 }]
            : [],
        ),
      );
      await service.remove(1n);
      expect(tx.saleReturn.updateMany).toHaveBeenCalledWith({
        where: { id: { in: [7n] } },
        data: { deletedAt: expect.any(Date) },
      });
      expect(tx.saleReturnItem.updateMany).toHaveBeenCalledWith({
        where: { saleReturnId: { in: [7n] } },
        data: { deletedAt: expect.any(Date) },
      });
      expect(tx.payment.findMany).toHaveBeenCalledWith({
        where: {
          referenceNumber: { in: ["SRT-1"] },
          customerId: 5,
          type: "pay",
          deletedAt: null,
        },
      });
      expect(tx.payment.updateMany).toHaveBeenCalledWith({
        where: { id: { in: [300n] } },
        data: { deletedAt: expect.any(Date) },
      });
      // the refund had taken 80 out of the bank account: it goes back
      expect(tx.bankAccount.update).toHaveBeenCalledWith({
        where: { id: 2 },
        data: { currentBalance: { increment: 80 }, version: { increment: 1 } },
      });
    });

    it("BUG-08: deleting a Pending sale does not create phantom stock", async () => {
      prisma.sale.findFirst.mockResolvedValue(sale("Pending"));
      await service.remove(1n);
      expect(tx.stockBalance.updateMany).not.toHaveBeenCalled();
    });

    it("BUG-01: deleting a sale soft-deletes only its own receipt and RELEASES the old advance", async () => {
      prisma.sale.findFirst.mockResolvedValue(sale());
      tx.salePayment.findMany.mockResolvedValue([
        {
          id: 1n,
          paymentId: 100n,
          payment: { id: 100n, referenceNumber: "OLD-ADV" },
        },
        {
          id: 2n,
          paymentId: 101n,
          payment: { id: 101n, referenceNumber: "INV-1" },
        },
      ]);
      tx.payment.findMany.mockImplementation((a: any) =>
        Promise.resolve(
          a.where.id
            ? a.where.id.in.map((id: bigint) => ({
                id,
                amount: 50,
                type: "receive",
              }))
            : [],
        ),
      );
      await service.remove(1n);
      const softDeleted = tx.payment.updateMany.mock.calls
        .filter((c: any) => c[0].data.deletedAt)
        .map((c: any) => c[0].where);
      expect(softDeleted).toContainEqual({ id: { in: [101n] } });
      expect(
        JSON.stringify(softDeleted, (_, v) =>
          typeof v === "bigint" ? v.toString() : v,
        ),
      ).not.toContain("100");
      expect(tx.salePayment.deleteMany).toHaveBeenCalledWith({
        where: { id: { in: [1n] } },
      });
      // the sweep by reference number no longer deletes arbitrary payments
      const sweep = tx.payment.updateMany.mock.calls.find(
        (c: any) => c[0].where.referenceNumber,
      );
      expect(sweep[0].where.paymentMethod).toBe("adjustment");
    });
  });
});
