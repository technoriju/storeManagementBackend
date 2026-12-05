import { Test } from "@nestjs/testing";
import { ConflictException } from "@nestjs/common";
import { SalesService } from "./sales.service";
import { PrismaService } from "../../infrastructure/data-access/prisma/prisma.service";

describe("SalesService - audit regression tests", () => {
  let service: SalesService;
  let tx: any;
  let prisma: any;

  const mkTx = (): any => ({
    product: { findUnique: jest.fn(), update: jest.fn() },
    productUnit: { findUnique: jest.fn(), create: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
    warehouse: { findUnique: jest.fn().mockResolvedValue({ id: 1 }), findFirst: jest.fn().mockResolvedValue({ id: 1 }) },
    branch: { findUnique: jest.fn() },
    customer: { findUnique: jest.fn().mockResolvedValue({ id: 5, outstandingBalance: 0 }), update: jest.fn() },
    sale: { create: jest.fn(), update: jest.fn() },
    saleItem: { updateMany: jest.fn(), deleteMany: jest.fn(), createMany: jest.fn() },
    saleReturnItem: { findMany: jest.fn().mockResolvedValue([]) },
    salePayment: { findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn(), deleteMany: jest.fn(), delete: jest.fn(), create: jest.fn() },
    payment: { updateMany: jest.fn(), update: jest.fn().mockResolvedValue({}), create: jest.fn().mockResolvedValue({ id: 50n }), findMany: jest.fn().mockResolvedValue([]) },
    stockBalance: { updateMany: jest.fn().mockResolvedValue({ count: 1 }), create: jest.fn() },
    stockTransaction: { create: jest.fn() },
  });

  beforeEach(async () => {
    tx = mkTx();
    prisma = {
      sale: { findFirst: jest.fn(), findMany: jest.fn(), update: jest.fn() },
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
    tx.product.findUnique.mockResolvedValue({ id: 10n, baseUnitId: 1, productUnits: [pu] });
    tx.productUnit.findUnique.mockResolvedValue(pu);
  };
  const createDto = (status: string, extra: any = {}): any => ({
    invoiceNumber: "INV-1",
    saleDate: "2026-12-05",
    status,
    subTotal: 100, taxTotal: 0, discountTotal: 0, grandTotal: 100,
    paid: 0, due: 100,
    items: [{ productId: "10", quantity: 4, unitPrice: 25, total: 100 }],
    ...extra,
  });

  describe("create", () => {
    it("BUG-05: a Pending sale does NOT deduct stock", async () => {
      arrangeProduct();
      tx.sale.create.mockResolvedValue({ id: 1n, status: "Pending", items: [] });
      await service.create(createDto("Pending"));
      expect(tx.stockBalance.updateMany).not.toHaveBeenCalled();
      expect(tx.stockTransaction.create).not.toHaveBeenCalled();
    });

    it("a Completed sale deducts stock exactly once, atomically", async () => {
      arrangeProduct();
      tx.sale.create.mockResolvedValue({ id: 1n, status: "Completed", items: [] });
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
      tx.sale.create.mockResolvedValue({ id: 1n, status: "Completed", items: [] });
      tx.stockBalance.updateMany.mockResolvedValue({ count: 0 });
      await expect(service.create(createDto("Completed"))).rejects.toBeInstanceOf(ConflictException);
    });

    it("BUG-15: a retried request with the same clientRequestId returns the existing sale and creates nothing", async () => {
      prisma.sale.findFirst.mockResolvedValue({ id: 1n, invoiceNumber: "INV-1", clientRequestId: "abc", items: [] });
      await service.create(createDto("Completed", { clientRequestId: "abc" }));
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(tx.sale.create).not.toHaveBeenCalled();
    });

    it("BUG-10: negative amounts and empty item lists are rejected", async () => {
      await expect(service.create(createDto("Completed", { paid: -5 }))).rejects.toThrow(/negative/);
      await expect(service.create(createDto("Completed", { items: [] }))).rejects.toThrow(/at least one item/);
      await expect(
        service.create(createDto("Completed", { items: [{ productId: "10", quantity: 0, unitPrice: 1, total: 0 }] })),
      ).rejects.toThrow(/greater than zero/);
    });

    it("paid greater than grandTotal is still accepted (POS sends previous-due payments in 'paid')", async () => {
      arrangeProduct();
      tx.sale.create.mockResolvedValue({ id: 1n, status: "Completed", items: [] });
      await expect(service.create(createDto("Completed", { paid: 250, due: 0 }))).resolves.toBeDefined();
    });
  });

  describe("update", () => {
    const existing = (status: string) => ({
      id: 1n, invoiceNumber: "INV-1", status, warehouseId: 1, customerId: null,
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
        items: [{ productId: "10", quantity: 5, unitPrice: 10, total: 50 }],
      } as any);
      const calls = tx.stockBalance.updateMany.mock.calls.map((c: any) => c[0].data.quantity.increment);
      expect(calls).toEqual([-5]);
    });

    it("BUG-01: editing 'paid' never modifies/deletes an advance payment that was applied to the sale", async () => {
      prisma.sale.findFirst.mockResolvedValue(existing("Completed"));
      tx.sale.update.mockResolvedValue({ id: 1n, items: [] });
      tx.salePayment.findMany.mockResolvedValue([
        { id: 1n, paymentId: 100n, payment: { id: 100n, amount: 200, referenceNumber: "OLD-ADV" } }, // old advance
        { id: 2n, paymentId: 101n, payment: { id: 101n, amount: 50, referenceNumber: "INV-1" } },     // receipt taken with sale
      ]);
      await service.update(1n, { paid: 300 } as any);
      // fresh receipt becomes 300 - 200 (advance) = 100; advance payment (id 100) untouched
      expect(tx.payment.update).toHaveBeenCalledTimes(1);
      expect(tx.payment.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 101n }, data: expect.objectContaining({ amount: 100 }) }),
      );
      expect(tx.salePayment.delete).not.toHaveBeenCalledWith({ where: { id: 1n } });
    });
  });

  describe("remove", () => {
    const sale = (status = "Completed") => ({
      id: 1n, invoiceNumber: "INV-1", status, warehouseId: 1, customerId: 5, deletedAt: null,
      items: [{ productId: 10n, quantity: 5, productUnit: pu }],
    });

    it("BUG-08: restocks only the quantity not already returned (sold 5, returned 2 => +3)", async () => {
      prisma.sale.findFirst.mockResolvedValue(sale());
      tx.saleReturnItem.findMany.mockResolvedValue([{ productId: 10n, productUnitId: null, quantity: 2 }]);
      await service.remove(1n);
      expect(tx.stockBalance.updateMany).toHaveBeenCalledWith({
        where: { productId: 10n, warehouseId: 1 },
        data: { quantity: { increment: 3 } },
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
        { id: 1n, paymentId: 100n, payment: { id: 100n, referenceNumber: "OLD-ADV" } },
        { id: 2n, paymentId: 101n, payment: { id: 101n, referenceNumber: "INV-1" } },
      ]);
      await service.remove(1n);
      const softDeleted = tx.payment.updateMany.mock.calls.filter((c: any) => c[0].data.deletedAt).map((c: any) => c[0].where);
      expect(softDeleted).toContainEqual({ id: { in: [101n] } });
      expect(JSON.stringify(softDeleted, (_, v) => (typeof v === "bigint" ? v.toString() : v))).not.toContain("100");
      expect(tx.salePayment.deleteMany).toHaveBeenCalledWith({ where: { id: { in: [1n] } } });
      // the sweep by reference number no longer deletes arbitrary payments
      const sweep = tx.payment.updateMany.mock.calls.find((c: any) => c[0].where.referenceNumber);
      expect(sweep[0].where.paymentMethod).toBe("adjustment");
    });
  });
});
