import { SalesService } from "./sales.service";

describe("Biller of a sale", () => {
  it("is the user who made the bill, also on other devices", async () => {
    const prisma: any = {
      sale: { findMany: jest.fn().mockResolvedValue([{ id: 7n }, { id: 8n }]) },
      auditLog: {
        findMany: jest
          .fn()
          .mockResolvedValue([
            { entityId: "7", user: { fullName: "Rahul Das" } },
          ]),
      },
    };
    const service: any = Object.create(SalesService.prototype);
    service.prisma = prisma;

    const sales: any = await service.findAll();

    expect(sales.map((s: any) => s.biller)).toEqual(["Rahul Das", null]);
    expect(prisma.auditLog.findMany.mock.calls[0][0].where).toEqual({
      entityType: "Sale",
      action: "create",
      entityId: { in: ["7", "8"] },
    });
  });
});
