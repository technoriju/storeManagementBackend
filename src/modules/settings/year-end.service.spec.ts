import { YearEndService } from "./year-end.service";

describe("closing a financial year", () => {
  const make = (over: any = {}) => {
    let lock: any = over.lock ?? null;
    const prisma: any = {
      setting: {
        findFirst: jest.fn(async () => lock && { value: JSON.stringify(lock) }),
        findUnique: jest.fn(async () => null),
      },
      sale: { count: jest.fn(async () => over.pending ?? 0) },
      purchase: { count: jest.fn(async () => 0) },
      auditLog: {
        findFirst: jest.fn(async () =>
          over.backup === false ? null : { id: 1 },
        ),
      },
      yearClosing: {
        create: jest.fn(over.create || (async ({ data }: any) => data)),
        findFirst: jest.fn(async () => over.saved ?? null),
      },
    };
    const settings: any = {
      setYearLock: jest.fn(async (dto: any) => {
        lock = { closedYear: dto.closedYear };
        return lock;
      }),
    };
    const reports: any = {
      getTrialBalance: jest.fn(async () => ({
        summary: {
          isBalanced: !over.difference,
          difference: over.difference || 0,
        },
      })),
      getStockReport: jest.fn(async () => ({ data: over.stock || [] })),
      getAnnualReport: jest.fn(async () => ({
        summary: {
          totalTurnover: 1000,
          totalSalesReturned: 0,
          totalPurchases: 600,
          totalPurchasesReturned: 0,
          totalExpenses: 50,
          totalNetProfit: 350,
        },
      })),
      getBalanceSheetReport: jest.fn(async () => ({
        data: [
          { category: "ASSETS", item: "Stock in Hand (at cost)", amount: 400 },
        ],
      })),
    };
    const integrity: any = {
      checkStock: async () => ({ mismatches: [] as any[] }),
      checkReceivables: async () => ({ issues: [] as any[] }),
    };
    const service = new YearEndService(prisma, settings, reports, integrity);
    return { service, prisma, settings, reports };
  };

  it("keeps the figures of 31 March when the year is closed", async () => {
    const { service, prisma, settings, reports } = make();
    await service.setYearLock({ closedYear: 2020 }, 4);
    expect(settings.setYearLock).toHaveBeenCalledTimes(1);
    expect(reports.getBalanceSheetReport).toHaveBeenCalledWith({
      endDate: "2021-03-31",
    });
    const { data } = prisma.yearClosing.create.mock.calls[0][0];
    expect(data).toMatchObject({ year: 2020, userId: 4 });
    expect(JSON.parse(data.figures)).toEqual(
      expect.arrayContaining([
        { group: "Year 2020-21", item: "Net profit", amount: 350 },
        { group: "ASSETS", item: "Stock in Hand (at cost)", amount: 400 },
      ]),
    );
  });

  it("refuses without a backup or with an unequal trial balance", async () => {
    for (const [over, text] of [
      [{ backup: false }, /No backup/],
      [{ difference: 5 }, /differ by ₹5/],
    ] as const) {
      const { service, settings } = make(over);
      await expect(service.setYearLock({ closedYear: 2020 })).rejects.toThrow(
        text,
      );
      expect(settings.setYearLock).not.toHaveBeenCalled();
    }
  });

  it("pending bills and stock below zero are shown but do not stop it", async () => {
    const { service } = make({
      pending: 2,
      stock: [{ productName: "Rice", quantity: -1, unitCost: 10 }],
    });
    const { checks } = await service.overview(2020);
    expect(checks.filter((c) => !c.ok).map((c) => [c.key, c.required])).toEqual(
      [
        ["open-bills", false],
        ["stock-below-zero", false],
      ],
    );
    await expect(
      service.setYearLock({ closedYear: 2020 }),
    ).resolves.toBeTruthy();
  });

  it("the year stays open when its figures cannot be saved", async () => {
    const { service, settings } = make({
      lock: { closedYear: 2019 },
      create: async () => {
        throw new Error("disk full");
      },
    });
    await expect(service.setYearLock({ closedYear: 2020 })).rejects.toThrow(
      "disk full",
    );
    expect(
      settings.setYearLock.mock.calls.map(([d]: any) => d.closedYear),
    ).toEqual([2020, 2019]);
  });

  it("opening a year again needs no checks and hides the old figures", async () => {
    const { service, prisma, reports } = make({
      lock: { closedYear: 2020 },
      saved: { createdAt: new Date(), figures: "[]" },
    });
    expect((await service.overview(2020)).closing).toBeTruthy();
    await service.setYearLock({ closedYear: 2019, reason: "Missing bill" });
    expect(reports.getTrialBalance).not.toHaveBeenCalled();
    expect(prisma.yearClosing.create).not.toHaveBeenCalled();
    expect((await service.overview(2020)).closing).toBeNull();
  });
});
