import { recalculateCustomerBalance } from "./customers.service";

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
