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
      payment: { update: jest.fn() },
      salePayment: { findMany: jest.fn().mockResolvedValue([]) },
      purchasePayment: { findMany: jest.fn().mockResolvedValue([]) },
      sale: { findUnique: jest.fn(), update: jest.fn() },
      saleReturn: { findMany: jest.fn().mockResolvedValue([]) },
      purchase: { findUnique: jest.fn(), update: jest.fn() },
      purchaseReturn: { findMany: jest.fn().mockResolvedValue([]) },
      customer: { findUnique: jest.fn().mockResolvedValue({ id: 1, sales: [], payments: [] }), update: jest.fn() },
      supplier: { findUnique: jest.fn().mockResolvedValue(null), update: jest.fn() },
    };
    prisma = {
      payment: { findFirst: jest.fn(), findUnique: jest.fn() },
      $transaction: jest.fn((cb: any) => cb(tx)),
    };
    const mod = await Test.createTestingModule({
      providers: [PaymentsService, { provide: PrismaService, useValue: prisma }],
    }).compile();
    service = mod.get(PaymentsService);
    jest.spyOn(service, "findOne").mockResolvedValue({ id: 9n, amount: 1000, customerId: 1, supplierId: null } as any);
  });

  it("deleting a payment reduces the invoice's paid amount and reopens its due", async () => {
    tx.payment.update.mockResolvedValue({ id: 9n });
    tx.salePayment.findMany.mockResolvedValue([{ saleId: 3n, paymentId: 9n }]);
    tx.sale.findUnique.mockResolvedValue({ id: 3n, paid: 1000, grandTotal: 1000 });
    await service.remove(9n);
    expect(tx.sale.update).toHaveBeenCalledWith({
      where: { id: 3n },
      data: { paid: 0, due: 1000, paymentStatus: "Unpaid" },
    });
  });

  it("editing the amount adjusts the invoice (1000 -> 400 leaves 600 due, Partial)", async () => {
    tx.payment.update.mockResolvedValue({ id: 9n, customerId: 1, supplierId: null });
    tx.salePayment.findMany.mockResolvedValue([{ saleId: 3n, paymentId: 9n }]);
    tx.sale.findUnique.mockResolvedValue({ id: 3n, paid: 1000, grandTotal: 1000 });
    await service.update(9n, { amount: 400 } as any);
    expect(tx.sale.update).toHaveBeenCalledWith({
      where: { id: 3n },
      data: { paid: 400, due: 600, paymentStatus: "Partial" },
    });
  });

  it("re-assigning a payment recalculates BOTH the old and the new customer", async () => {
    tx.payment.update.mockResolvedValue({ id: 9n, customerId: 2, supplierId: null });
    await service.update(9n, { customerId: 2 } as any);
    const ids = tx.customer.findUnique.mock.calls.map((c: any) => c[0].where.id).sort();
    expect(ids).toEqual([1, 2]);
  });

  it("rejects zero/negative amounts on update and in sync()", async () => {
    await expect(service.update(9n, { amount: -5 } as any)).rejects.toBeInstanceOf(BadRequestException);
    const createSpy = jest.spyOn(service, "create");
    const res = await service.sync([{ amount: -10, type: "receive" }, { amount: 0 }]);
    expect(res).toEqual([]);
    expect(createSpy).not.toHaveBeenCalled();
  });
});
