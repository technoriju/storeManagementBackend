import { ExpensesService } from "./expenses.service";

describe("ExpensesService.create", () => {
  const saved = { id: 1n, clientRequestId: "expense:a" };
  const prisma: any = {
    branch: { findFirst: jest.fn().mockResolvedValue({ id: 1 }) },
    user: { findFirst: jest.fn().mockResolvedValue({ id: 1 }) },
    expense: { findUnique: jest.fn(), create: jest.fn() },
    $transaction: jest.fn((cb: any) => cb(prisma)),
  };
  const service = new ExpensesService(prisma);
  const dto: any = {
    amount: 50,
    category: "Tea",
    clientRequestId: "expense:a",
  };

  beforeEach(() => jest.clearAllMocks());

  it("saves the request id with a new expense", async () => {
    prisma.expense.findUnique.mockResolvedValue(null);
    await service.create(dto);
    expect(prisma.expense.create.mock.calls[0][0].data).toMatchObject({
      amount: 50,
      clientRequestId: "expense:a",
    });
  });

  it("returns the saved expense when the app sends it again", async () => {
    prisma.expense.findUnique.mockResolvedValue(saved);
    expect(await service.create(dto)).toBe(saved);
    expect(prisma.expense.create).not.toHaveBeenCalled();
  });
});
