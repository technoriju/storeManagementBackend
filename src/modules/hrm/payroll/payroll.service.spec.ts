import { PayrollService } from "./payroll.service";

describe("PayrollService: a paid salary is an expense", () => {
  const slip = {
    id: 5,
    netSalary: 12000,
    month: "December",
    year: 2026,
    employeeName: "Ravi Das",
    paymentMethod: "BANK_TRANSFER",
    paymentDate: new Date("2026-12-27"),
  };
  let tx: any;
  let service: PayrollService;

  beforeEach(() => {
    tx = {
      payroll: {
        findFirst: jest.fn().mockResolvedValue(slip),
        findUnique: jest.fn().mockResolvedValue(slip),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn().mockResolvedValue(slip),
      },
      expense: {
        create: jest.fn(),
        update: jest.fn(),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      branch: { findFirst: jest.fn().mockResolvedValue({ id: 1 }) },
      user: { findFirst: jest.fn().mockResolvedValue({ id: 1 }) },
      setting: { findFirst: jest.fn().mockResolvedValue(null) },
      bankAccount: { update: jest.fn(), findUnique: jest.fn() },
    };
    tx.$transaction = (cb: any) => cb(tx);
    service = new PayrollService(tx);
  });

  it("records one expense when the slip is paid", async () => {
    await service.markPaid(5, { paymentMethod: "BANK_TRANSFER" });
    expect(tx.expense.create.mock.calls[0][0].data).toMatchObject({
      payrollId: 5,
      amount: 12000,
      paymentMethod: "BANK",
    });
  });

  it("records nothing when the slip was already paid", async () => {
    tx.payroll.updateMany.mockResolvedValue({ count: 0 });
    await service.markPaid(5, {});
    expect(tx.expense.create).not.toHaveBeenCalled();
  });

  it("takes the expense back when the slip is deleted", async () => {
    tx.expense.findFirst.mockResolvedValue({
      id: 7n,
      amount: 12000,
      bankAccountId: 3,
      createdAt: new Date(),
    });
    tx.bankAccount.findUnique.mockResolvedValue({ linkStartAt: null });
    await service.remove(5);
    expect(tx.expense.update.mock.calls[0][0].data.deletedAt).toBeInstanceOf(
      Date,
    );
    expect(tx.bankAccount.update.mock.calls[0][0].data.currentBalance).toEqual({
      increment: 12000,
    });
  });

  it("leaves slips alone that were paid before this rule", async () => {
    await service.remove(5);
    expect(tx.expense.update).not.toHaveBeenCalled();
    expect(tx.bankAccount.update).not.toHaveBeenCalled();
  });
});
