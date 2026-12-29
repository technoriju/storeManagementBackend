import {
  calculateCustomerLedger,
  recalculateCustomerBalance,
} from "./customers.service";
import { calculateSupplierLedger } from "../suppliers/suppliers.service";

describe("recalculateCustomerBalance - soft deleted returns (BUG-03)", () => {
  it("asks the database for ACTIVE returns only, so a deleted return no longer reduces the balance", async () => {
    const prisma: any = {
      customer: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ id: 1, sales: [], payments: [] }),
        update: jest.fn(),
      },
    };
    await recalculateCustomerBalance(prisma, 1);
    const include = prisma.customer.findUnique.mock.calls[0][0].include;
    expect(include.sales.select.returns.where).toEqual({ deletedAt: null });
  });
});

describe("ledger = bills - returns - payments", () => {
  const bill = (id: number, total: number, extra: any = {}) => ({
    id,
    status: "Completed",
    grandTotal: total,
    createdAt: new Date(2026, 0, id),
    ...extra,
  });

  it.each([
    ["customer", calculateCustomerLedger, "receive"],
    ["supplier", calculateSupplierLedger, "pay"],
  ])(
    "%s: the previous due or advance printed on a bill never changes the balance",
    (_, ledger: any, type) => {
      const bills = [
        bill(1, 500),
        bill(3, 300, { showPreviousBalance: true, previousDue: 900 }),
        bill(4, 200, { showPreviousBalance: true, advancePayment: 700 }),
      ];
      const payments = [
        { id: 1, amount: 500, type, createdAt: new Date(2026, 0, 2) },
      ];
      expect(ledger(bills, payments)).toBe(500);
      // an older bill deleted afterwards leaves exactly the rest
      expect(ledger(bills.slice(1), payments)).toBe(0);
    },
  );
});

describe("deleting a customer or supplier", () => {
  const { CustomersService } = require("./customers.service");
  const { SuppliersService } = require("../suppliers/suppliers.service");

  it.each([
    ["customer", CustomersService, 374, /due of ₹374\.00/],
    ["customer", CustomersService, -50, /advance of ₹50\.00/],
    ["supplier", SuppliersService, 1500, /due of ₹1500\.00/],
  ])(
    "refuses a %s with an open balance",
    async (model, Service, balance, why) => {
      const update = jest.fn();
      const row = { id: 1, name: "Ravi", outstandingBalance: balance };
      const prisma = { [model]: { findFirst: async () => row, update } };
      await expect(new Service(prisma as any).remove(1)).rejects.toThrow(why);
      expect(update).not.toHaveBeenCalled();
    },
  );

  it("deletes one whose balance is settled", async () => {
    const update = jest.fn();
    const row = { id: 1, name: "Ravi", outstandingBalance: 0 };
    const prisma = { customer: { findFirst: async () => row, update } };
    await new CustomersService(prisma as any).remove(1);
    expect(update).toHaveBeenCalledTimes(1);
  });
});
