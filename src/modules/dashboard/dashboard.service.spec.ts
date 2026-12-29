import { Test, TestingModule } from "@nestjs/testing";
import { DashboardService } from "./dashboard.service";
import { PrismaService } from "../../infrastructure/data-access/prisma/prisma.service";
import { ReportsService } from "../reports/reports.service";

describe("DashboardService", () => {
  let service: DashboardService;
  let prisma: PrismaService;

  const mockPrisma = {
    sale: {
      aggregate: jest.fn().mockResolvedValue({
        _sum: { grandTotal: 15970.84 },
        _count: { id: 45 },
      }),
      findMany: jest.fn().mockResolvedValue([]),
      groupBy: jest.fn().mockResolvedValue([]),
    },
    purchase: {
      aggregate: jest.fn().mockResolvedValue({ _sum: { grandTotal: 2116.4 } }),
      findMany: jest.fn().mockResolvedValue([]),
    },
    expense: {
      aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 0 } }),
    },
    saleReturn: {
      aggregate: jest.fn().mockResolvedValue({ _sum: { totalAmount: 0 } }),
    },
    purchaseReturn: {
      aggregate: jest.fn().mockResolvedValue({ _sum: { totalAmount: 0 } }),
    },
    customer: {
      count: jest.fn().mockResolvedValue(10),
      aggregate: jest
        .fn()
        .mockResolvedValue({ _sum: { outstandingBalance: 7833.59 } }),
    },
    supplier: {
      count: jest.fn().mockResolvedValue(2),
    },
    product: {
      count: jest.fn().mockResolvedValue(993),
    },
    stockBalance: {
      findMany: jest.fn().mockResolvedValue([]),
      groupBy: jest.fn().mockResolvedValue([]),
    },
  };

  const profit = {
    costOfGoodsSold: 0,
    grossProfit: 0,
    grossProfitMargin: 0,
  };
  const mockReports = {
    getProfitReport: jest.fn().mockResolvedValue({ summary: profit }),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DashboardService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: ReportsService, useValue: mockReports },
      ],
    }).compile();

    service = module.get<DashboardService>(DashboardService);
    prisma = module.get<PrismaService>(PrismaService);
  });

  it("should be defined", () => {
    expect(service).toBeDefined();
  });

  it("should return aggregated metrics with real values and proper shapes", async () => {
    const metrics = await service.getMetrics();
    expect(metrics).toBeDefined();
    expect(metrics.totalSales).toBe(15970.84);
    expect(metrics.totalPurchases).toBe(2116.4);
    expect(metrics.totalCustomers).toBe(10);
    expect(metrics.totalSuppliers).toBe(2);
    expect(metrics.totalProducts).toBe(993);
    // No unpaid bill without a customer in this mock (_sum.due is not set)
    expect(metrics.outstanding).toBe(7833.59);
    expect(Array.isArray(metrics.weeklySalesData)).toBe(true);
    expect(Array.isArray(metrics.monthlySalesData)).toBe(true);
    expect(Array.isArray(metrics.hourlySalesData)).toBe(true);
    expect(metrics.customerDistribution).toBeDefined();
  });

  it("should utilize memory cache on repeated calls within TTL", async () => {
    service.clearCache();
    const firstCall = await service.getMetrics();
    const secondCall = await service.getMetrics();
    expect(firstCall).toEqual(secondCall);
  });

  it("should show the profit of the profit report, less today's expenses", async () => {
    service.clearCache();
    mockReports.getProfitReport.mockResolvedValueOnce({
      summary: {
        costOfGoodsSold: 600,
        grossProfit: 400,
        grossProfitMargin: 40,
      },
    });
    mockPrisma.expense.aggregate.mockResolvedValueOnce({
      _sum: { amount: 150 },
    });

    const metrics = await service.getMetrics(undefined, "2026-10-15");
    expect(mockReports.getProfitReport).toHaveBeenLastCalledWith(
      expect.objectContaining({
        startDate: "2026-10-15",
        endDate: "2026-10-15",
      }),
    );
    expect(metrics.todayCogs).toBe(600);
    expect(metrics.profit).toBe(400);
    expect(metrics.netProfit).toBe(250);
    expect(metrics.profitMargin).toBe(40);
  });

  it("should put today's bills in the hourly and weekly charts", async () => {
    service.clearCache();
    mockPrisma.sale.findMany.mockImplementation(async ({ where }: any) =>
      where.saleDate
        ? [
            { saleDate: new Date(2026, 9, 15, 14, 30), grandTotal: 500 },
            { saleDate: new Date(2026, 9, 14, 14, 30), grandTotal: 90 },
          ]
        : [],
    );
    const metrics = await service.getMetrics(undefined, "2026-10-15");
    mockPrisma.sale.findMany.mockResolvedValue([]);
    expect(metrics.hourlySalesData.map((h) => h.sales)).toEqual([
      0, 0, 0, 500, 0, 0, 0,
    ]);
    expect(metrics.weeklySalesData.map((d) => d.sales)).toEqual([
      0, 0, 0, 0, 0, 90, 500,
    ]);
    expect(metrics.weeklySalesData[6].label).toBe("Thu");
  });

  it("should filter metrics by specific date when date argument is provided", async () => {
    service.clearCache();
    const res = await service.getMetrics(undefined, "2026-10-15");
    expect(res.selectedDate).toBe("2026-10-15");
    expect(mockPrisma.sale.aggregate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          saleDate: expect.any(Object),
          status: { in: expect.arrayContaining(["Completed"]) },
        }),
      }),
    );
  });

  it("counts the dues of bills without a customer as outstanding", async () => {
    service.clearCache();
    mockPrisma.sale.aggregate.mockImplementation(async ({ where }: any) => ({
      _sum: { grandTotal: 100, due: where.customerId === null ? 250.5 : 9999 },
      _count: { id: 1 },
    }));
    expect((await service.getMetrics()).outstanding).toBe(8084.09);
  });

  it("should exclude soft-deleted sales and purchases from every sale/purchase query", async () => {
    service.clearCache();
    jest.clearAllMocks();
    await service.getMetrics();
    const calls = [
      ...(mockPrisma.sale.aggregate as jest.Mock).mock.calls,
      ...(mockPrisma.sale.findMany as jest.Mock).mock.calls,
      ...(mockPrisma.sale.groupBy as jest.Mock).mock.calls,
      ...(mockPrisma.purchase.aggregate as jest.Mock).mock.calls,
      ...(mockPrisma.purchase.findMany as jest.Mock).mock.calls,
    ];
    expect(calls.length).toBe(11);
    for (const [args] of calls) {
      expect(args.where.deletedAt).toBeNull();
    }
  });
});
