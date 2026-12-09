import { Test } from "@nestjs/testing";
import { BadRequestException } from "@nestjs/common";
import { PaymentsService } from "./payments.service";
import { PrismaService } from "../../infrastructure/data-access/prisma/prisma.service";

describe("PaymentsService - invoice sync on edit/delete (BUG-12)", () => {
  let service: PaymentsService;
  let tx: any;
  let prisma: any;

  beforeEach(async () => {
    tx = {
      payment: {
        update: jest.fn(),
        create: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      salePayment: {
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn(),
        create: jest.fn(),
      },
      purchasePayment: {
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn(),
        create: jest.fn(),
      },
      sale: {
        findUnique: jest.fn(),
        update: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      saleReturn: { findMany: jest.fn().mockResolvedValue([]) },
      purchase: { findUnique: jest.fn(), update: jest.fn() },
      purchaseReturn: { findMany: jest.fn().mockResolvedValue([]) },
      customer: {
        findUnique: jest.fn((a: any) =>
          Promise.resolve({ id: a.where.id, sales: [], payments: [] }),
        ),
        update: jest.fn(),
      },
      supplier: {
        findUnique: jest.fn().mockResolvedValue(null),
        update: jest.fn(),
      },
    };
    prisma = {
      payment: { findFirst: jest.fn(), findUnique: jest.fn() },
      $transaction: jest.fn((cb: any) => cb(tx)),
    };
    const mod = await Test.createTestingModule({
      providers: [
        PaymentsService,
        { provide: PrismaService, useValue: prisma },
      ],
    }).compile();
    service = mod.get(PaymentsService);
    jest.spyOn(service, "findOne").mockResolvedValue({
      id: 9n,
      amount: 1000,
      customerId: 1,
      supplierId: null,
    } as any);
  });

  it("deleting a payment reduces the invoice's paid amount and reopens its due", async () => {
    tx.payment.update.mockResolvedValue({ id: 9n });
    tx.salePayment.findMany.mockResolvedValue([{ saleId: 3n, paymentId: 9n }]);
    tx.sale.findUnique.mockResolvedValue({
      id: 3n,
      paid: 1000,
      grandTotal: 1000,
    });
    await service.remove(9n);
    expect(tx.sale.update).toHaveBeenCalledWith({
      where: { id: 3n },
      data: { paid: 0, due: 1000, paymentStatus: "Unpaid" },
    });
  });

  it("editing the amount adjusts the invoice (1000 -> 400 leaves 600 due, Partial)", async () => {
    tx.payment.update.mockResolvedValue({
      id: 9n,
      customerId: 1,
      supplierId: null,
    });
    tx.salePayment.findMany.mockResolvedValue([{ saleId: 3n, paymentId: 9n }]);
    tx.sale.findUnique.mockResolvedValue({
      id: 3n,
      paid: 1000,
      grandTotal: 1000,
    });
    await service.update(9n, { amount: 400 } as any);
    expect(tx.sale.update).toHaveBeenCalledWith({
      where: { id: 3n },
      data: { paid: 400, due: 600, paymentStatus: "Partial" },
    });
  });

  it("re-assigning a payment recalculates BOTH the old and the new customer", async () => {
    tx.payment.update.mockResolvedValue({
      id: 9n,
      customerId: 2,
      supplierId: null,
    });
    await service.update(9n, { customerId: 2 } as any);
    // ledger recalculations (calls that load the ledger), not the existence check of the new customer
    const ids = tx.customer.findUnique.mock.calls
      .filter((c: any) => c[0].include)
      .map((c: any) => c[0].where.id)
      .sort();
    expect(ids).toEqual([1, 2]);
  });

  it("PAY-01/03: a receipt is allocated across invoices with allocatedAmount and is never split or edited", async () => {
    tx.payment.create.mockResolvedValue({
      id: 50n,
      amount: 700,
      type: "receive",
      customerId: 1,
    });
    tx.sale.findMany.mockResolvedValue([
      { id: 1n, paid: 0, due: 500 },
      { id: 2n, paid: 0, due: 400 },
    ]);
    tx.sale.findUnique.mockImplementation((a: any) =>
      Promise.resolve(
        a.where.id === 1n
          ? { id: 1n, paid: 500, due: 0 }
          : { id: 2n, paid: 200, due: 200 },
      ),
    );
    await service.create({
      amount: 700,
      type: "receive",
      customerId: 1,
    } as any);

    expect(tx.payment.create).toHaveBeenCalledTimes(1);
    expect(tx.payment.update).not.toHaveBeenCalled();
    expect(tx.sale.updateMany).toHaveBeenCalledWith({
      where: { id: 1n, due: { gte: 500 } },
      data: { paid: { increment: 500 }, due: { decrement: 500 } },
    });
    expect(tx.salePayment.create).toHaveBeenCalledWith({
      data: { saleId: 1n, paymentId: 50n, allocatedAmount: 500 },
    });
    expect(tx.salePayment.create).toHaveBeenCalledWith({
      data: { saleId: 2n, paymentId: 50n, allocatedAmount: 200 },
    });
    // only posted invoices are considered
    expect(tx.sale.findMany.mock.calls[0][0].where.status.in).toContain(
      "Completed",
    );
  });

  it("rejects zero/negative amounts on update", async () => {
    await expect(
      service.update(9n, { amount: -5 } as any),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it("no longer exposes the unvalidated sync() bulk path (re-audit RA-02)", () => {
    expect((service as any).sync).toBeUndefined();
  });
});

describe("PaymentsService.findAll - customer/supplier/date filters", () => {
  let service: PaymentsService;
  let prisma: any;

  beforeEach(async () => {
    prisma = { payment: { findMany: jest.fn().mockResolvedValue([]) } };
    const mod = await Test.createTestingModule({
      providers: [
        PaymentsService,
        { provide: PrismaService, useValue: prisma },
      ],
    }).compile();
    service = mod.get(PaymentsService);
  });

  const whereOf = () => prisma.payment.findMany.mock.calls[0][0].where;

  it("returns all non-deleted payments when no filter is given", async () => {
    await service.findAll();
    expect(whereOf()).toEqual({ deletedAt: null });
  });

  it("filters by customerId and supplierId", async () => {
    await service.findAll({ customerId: 5, supplierId: 7 });
    expect(whereOf()).toEqual({
      deletedAt: null,
      customerId: 5,
      supplierId: 7,
    });
  });

  it("filters by whole-day payment date range", async () => {
    await service.findAll({ startDate: "2026-12-01", endDate: "2026-12-09" });
    const { gte, lte } = whereOf().paymentDate;
    expect([gte.getHours(), gte.getMinutes(), gte.getSeconds()]).toEqual([
      0, 0, 0,
    ]);
    expect([lte.getHours(), lte.getMinutes(), lte.getSeconds()]).toEqual([
      23, 59, 59,
    ]);
    expect(lte.getTime()).toBeGreaterThan(gte.getTime());
  });

  it("rejects an invalid date", async () => {
    await expect(service.findAll({ startDate: "not-a-date" })).rejects.toThrow(
      BadRequestException,
    );
    expect(prisma.payment.findMany).not.toHaveBeenCalled();
  });
});
