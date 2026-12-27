import { accountForMethod, moveAccount } from "./payment-account.helper";

const make = (map: any, account: any = {}) => ({
  setting: {
    findFirst: jest
      .fn()
      .mockResolvedValue(map ? { value: JSON.stringify(map) } : null),
  },
  bankAccount: {
    findFirst: jest.fn(({ where }: any) =>
      Promise.resolve(where.id === 9 ? null : { id: where.id }),
    ),
    findUnique: jest.fn().mockResolvedValue(account),
    update: jest.fn(),
  },
});

describe("payment method -> bank account", () => {
  it("links nothing until the owner chose the accounts", async () => {
    expect(await accountForMethod(make(null), "CASH")).toBeNull();
  });

  it("uses the account of the method", async () => {
    const tx = make({ CASH: 1, UPI: 2, BANK: 3, CARD: 9 });
    expect(await accountForMethod(tx, "Cash")).toBe(1);
    expect(await accountForMethod(tx, undefined)).toBe(1);
    expect(await accountForMethod(tx, "upi")).toBe(2);
    expect(await accountForMethod(tx, "online")).toBe(3);
    expect(await accountForMethod(tx, "cheque")).toBeNull();
    expect(await accountForMethod(tx, "card")).toBeNull(); // deleted account
  });

  it("never moves an account for a balance correction", async () => {
    expect(await accountForMethod(make({ CASH: 1 }), "adjustment")).toBeNull();
  });
});

describe("moveAccount", () => {
  const start = new Date("2026-12-27T10:00:00Z");

  it("adds the change", async () => {
    const tx = make(null);
    await moveAccount(tx, 1, -12.345);
    expect(tx.bankAccount.update.mock.calls[0][0].data.currentBalance).toEqual({
      increment: -12.35,
    });
  });

  it("leaves out entries that are already part of the typed-in balance", async () => {
    const tx = make(null, { linkStartAt: start });
    await moveAccount(tx, 1, 50, new Date("2026-12-27T09:00:00Z"));
    expect(tx.bankAccount.update).not.toHaveBeenCalled();
    await moveAccount(tx, 1, 50, new Date("2026-12-27T11:00:00Z"));
    expect(tx.bankAccount.update).toHaveBeenCalledTimes(1);
  });
});
