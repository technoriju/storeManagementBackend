import { CustomersService } from "./customers.service";
import { SuppliersService } from "../suppliers/suppliers.service";

describe.each([
  ["customer", CustomersService, "customers:adjust_balance", "sales"],
  ["supplier", SuppliersService, "suppliers:adjust_balance", "purchases"],
] as const)("opening balance of a %s", (kind, Service, permission, bills) => {
  let row: any;
  let lock: any;
  const table = {
    findFirst: async ({ where }: any) => (where.id === row?.id ? row : null),
    findUnique: async () => ({ ...row, payments: [], [bills]: [] }),
    create: async ({ data }: any) => (row = { id: 1, ...data }),
    update: async ({ data }: any) => {
      for (const [k, v] of Object.entries(data))
        if (v !== undefined) row[k] = v;
      return row;
    },
  };
  const prisma: any = {
    [kind]: table,
    setting: { findFirst: async () => lock },
    $transaction: (cb: any) => cb(prisma),
  };
  const service = new Service(prisma);
  const owner = { permissions: ["*"] };

  beforeEach(() => {
    row = undefined;
    lock = null;
  });

  it("is what the party owes before the first bill", async () => {
    const made: any = await service.create(
      { name: "A", openingBalance: 1500.5 },
      { permissions: [permission] },
    );
    expect(made).toMatchObject({
      openingBalance: 1500.5,
      outstandingBalance: 1500.5,
    });
    await service.update(1, { openingBalance: -200 }, owner);
    expect(row).toMatchObject({
      openingBalance: -200,
      outstandingBalance: -200,
    });
  });

  it("needs the permission to change a balance", async () => {
    const cashier = { permissions: ["pos:create", `${kind}s:manage`] };
    await expect(
      service.create({ name: "A", openingBalance: 10 }, cashier),
    ).rejects.toThrow(/permission/);
    await service.create({ name: "A" }, cashier);
    expect(row).toMatchObject({ openingBalance: 0, outstandingBalance: 0 });
    // Sending it back unchanged with another edit is no change
    await service.update(1, { name: "B", openingBalance: 0 }, cashier);
    expect(row.name).toBe("B");
    await expect(
      service.update(1, { openingBalance: 5 }, cashier),
    ).rejects.toThrow(/permission/);
  });

  it("stays when the year the party was added in is closed", async () => {
    await service.create({ name: "A", openingBalance: 10 }, owner);
    row.createdAt = new Date(2026, 5, 1);
    lock = { value: '{"closedYear":2026}' };
    await expect(
      service.update(1, { openingBalance: 5 }, owner),
    ).rejects.toThrow(/closed/);
    await service.update(1, { name: "C" }, owner);
    expect(row).toMatchObject({ name: "C", openingBalance: 10 });
  });
});
