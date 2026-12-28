import { Test, TestingModule } from "@nestjs/testing";
import { ReportsService } from "./reports.service";
import { PrismaService } from "../../infrastructure/data-access/prisma/prisma.service";

describe("ReportsService", () => {
  let service: ReportsService;
  let prisma: PrismaService;

  const mockPrisma = {
    sale: {
      aggregate: jest.fn().mockResolvedValue({
        _count: { id: 5 },
        _sum: {
          subTotal: 1000,
          taxTotal: 180,
          discountTotal: 50,
          grandTotal: 1130,
          paid: 1000,
          due: 130,
        },
      }),
      count: jest.fn().mockResolvedValue(5),
      findMany: jest.fn().mockResolvedValue([
        {
          id: "sale-1",
          invoiceNumber: "INV-001",
          saleDate: new Date("2026-09-01"),
          customer: {
            id: "cust-1",
            name: "John Doe",
            phone: "1234567890",
            email: "john@example.com",
          },
          branch: { id: "branch-1", name: "Main Branch" },
          warehouse: { id: "wh-1", name: "Main WH" },
          payments: [
            {
              payment: {
                id: "p-1",
                amount: 1500,
                paymentMethod: "CASH",
                paymentDate: new Date(),
              },
            },
          ],
          items: [
            {
              productId: "prod-1",
              quantity: 2,
              unitPrice: 500,
              product: { prices: [{ priceType: "PURCHASE", price: 300 }] },
            },
          ],
          returns: [],
          _count: { items: 1 },
          subTotal: 1000,
          taxTotal: 180,
          discountTotal: 50,
          grandTotal: 1130,
          paid: 1000,
          due: 130,
          paymentStatus: "Partial",
          status: "COMPLETED",
        },
      ]),
    },
    purchase: {
      aggregate: jest.fn().mockResolvedValue({
        _count: { id: 3 },
        _sum: {
          subTotal: 800,
          taxTotal: 144,
          discountTotal: 0,
          grandTotal: 944,
        },
      }),
      count: jest.fn().mockResolvedValue(3),
      findMany: jest.fn().mockResolvedValue([
        {
          id: "pur-1",
          invoiceNumber: "BILL-001",
          purchaseDate: new Date("2026-09-01"),
          supplier: { id: "sup-1", name: "ABC Suppliers", phone: "9876543210" },
          branch: { id: "branch-1", name: "Main Branch" },
          warehouse: { id: "wh-1", name: "Main WH" },
          payments: [
            {
              payment: {
                id: "p-2",
                amount: 500,
                paymentMethod: "BANK_TRANSFER",
                paymentDate: new Date(),
              },
            },
          ],
          _count: { items: 2 },
          subTotal: 800,
          taxTotal: 144,
          discountTotal: 0,
          grandTotal: 944,
          paid: 500,
          due: 444,
          paymentStatus: "Partial",
          status: "COMPLETED",
        },
      ]),
    },
    income: {
      findMany: jest.fn().mockResolvedValue([]),
      aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 70 } }),
    },
    expense: {
      aggregate: jest.fn().mockResolvedValue({
        _count: { id: 2 },
        _sum: { amount: 150 },
        _avg: { amount: 75 },
      }),
      groupBy: jest
        .fn()
        .mockResolvedValue([
          { category: "Utilities", _sum: { amount: 150 }, _count: { id: 2 } },
        ]),
      count: jest.fn().mockResolvedValue(2),
      findMany: jest.fn().mockResolvedValue([
        {
          id: "exp-1",
          expenseDate: new Date("2026-09-02"),
          category: "Utilities",
          amount: 150,
          description: "Electricity bill",
          branch: { id: "b-1", name: "Main Branch" },
          user: { id: "u-1", fullName: "Admin User", username: "admin" },
        },
      ]),
    },
    stockBalance: {
      aggregate: jest.fn().mockResolvedValue({
        _count: { id: 10 },
        _sum: { quantity: 150 },
      }),
      count: jest.fn().mockResolvedValue(10),
      findMany: jest.fn().mockResolvedValue([
        {
          id: "sb-1",
          productId: "prod-1",
          quantity: 25,
          warehouse: { id: "wh-1", name: "Main WH" },
          product: {
            productCode: "PRD-1",
            name: "Product 1",
            sku: "SKU-1",
            category: { id: "c-1", name: "Category A" },
            brand: { id: "b-1", name: "Brand A" },
            baseUnit: { id: "u-1", name: "Piece", shortName: "PCS" },
            lowStockLevel: 5,
            prices: [{ priceType: "PURCHASE", price: 200 }],
          },
        },
      ]),
    },
    stockTransaction: {
      count: jest.fn().mockResolvedValue(4),
      findMany: jest.fn().mockResolvedValue([
        {
          id: "st-1",
          createdAt: new Date("2026-09-01"),
          productId: "prod-1",
          warehouseId: "wh-1",
          transactionType: "PURCHASE",
          referenceId: "REF-1",
          baseQuantity: 10,
          product: {
            id: "prod-1",
            name: "Product 1",
            sku: "SKU-1",
            productCode: "PRD-1",
          },
          warehouse: { id: "wh-1", name: "Main WH" },
          unit: { id: "u-1", name: "Piece", shortName: "PCS" },
        },
      ]),
    },
    customer: {
      findMany: jest.fn().mockResolvedValue([
        {
          id: "cust-1",
          name: "Customer 1",
          phone: "1234567890",
          gstin: "29ABCDE1234F1Z5",
          creditLimit: 5000,
          payments: [
            { type: "receive", amount: 700 },
            { type: "pay", amount: 100 },
          ],
          sales: [{ grandTotal: 600 }, { grandTotal: 400 }],
        },
      ]),
    },
    saleReturn: {
      aggregate: jest.fn().mockResolvedValue({ _sum: { totalAmount: 40 } }),
      findMany: jest.fn().mockResolvedValue([
        {
          id: 1n,
          returnNumber: "SR-1",
          returnDate: new Date(2026, 8, 5),
          totalAmount: 100,
          sale: { customerId: "cust-1", invoiceNumber: "INV-001" },
        },
      ]),
    },
    purchaseReturn: {
      aggregate: jest.fn().mockResolvedValue({ _sum: { totalAmount: 60 } }),
      findMany: jest.fn().mockResolvedValue([
        {
          id: 2n,
          returnNumber: "PR-1",
          returnDate: new Date(2026, 8, 5),
          totalAmount: 200,
          purchase: { supplierId: "sup-1", invoiceNumber: "BILL-001" },
        },
      ]),
    },
    supplier: {
      findMany: jest.fn().mockResolvedValue([
        {
          id: "sup-1",
          name: "Supplier 1",
          phone: "9876543210",
          gstin: "29XYZDE1234F1Z5",
          payments: [{ type: "pay", amount: 1200 }],
          purchases: [{ grandTotal: 2000 }],
        },
      ]),
    },
    payment: {
      aggregate: jest.fn().mockResolvedValue({
        _count: { id: 3 },
        _sum: { amount: 2330 },
      }),
      groupBy: jest.fn().mockImplementation(async ({ by }) =>
        by[0] === "type"
          ? [
              { type: "receive", _sum: { amount: 1130 } },
              { type: "pay", _sum: { amount: 1200 } },
            ]
          : [
              {
                paymentMethod: "CASH",
                _sum: { amount: 1130 },
                _count: { id: 1 },
              },
              {
                paymentMethod: "BANK_TRANSFER",
                _sum: { amount: 1200 },
                _count: { id: 2 },
              },
            ],
      ),
      count: jest.fn().mockResolvedValue(3),
      findMany: jest.fn().mockResolvedValue([
        {
          id: "pay-1",
          paymentDate: new Date("2026-09-01"),
          amount: 1130,
          paymentMethod: "CASH",
          referenceNumber: "REF-PAY-1",
          salePayments: [
            {
              sale: {
                invoiceNumber: "INV-001",
                customer: { name: "John Doe" },
              },
            },
          ],
          purchasePayments: [],
        },
      ]),
    },
    saleItem: {
      findMany: jest.fn().mockResolvedValue([
        {
          quantity: 2,
          unitPrice: 500,
          product: { prices: [{ priceType: "PURCHASE", price: 300 }] },
        },
      ]),
      groupBy: jest.fn().mockResolvedValue([
        {
          productId: "prod-1",
          _sum: { quantity: 50, total: 25000 },
          _count: { id: 10 },
        },
      ]),
    },
    product: {
      count: jest.fn().mockResolvedValue(0),
      findMany: jest.fn().mockResolvedValue([
        {
          id: "prod-1",
          productCode: "PRD-1",
          name: "Product 1",
          sku: "SKU-1",
          lowStockLevel: 10,
          reorderLevel: 20,
          category: { name: "Electronics" },
          brand: { name: "Brand A" },
          baseUnit: { shortName: "PCS", name: "Piece" },
          stockBalances: [{ quantity: 3, warehouse: { name: "Main WH" } }],
        },
      ]),
    },
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ReportsService,
        {
          provide: PrismaService,
          useValue: mockPrisma,
        },
      ],
    }).compile();

    service = module.get<ReportsService>(ReportsService);
    prisma = module.get<PrismaService>(PrismaService);
  });

  it("should be defined", () => {
    expect(service).toBeDefined();
  });

  it("1. should return sales report", async () => {
    const res = await service.getSalesReport({});
    expect(res.summary.totalSalesCount).toBe(5);
    expect(res.summary.totalGrandTotal).toBe(1130);
    expect(res.data.length).toBe(1);
    expect(res.data[0].invoiceNumber).toBe("INV-001");
    // The bill's own part of a payment that covers several bills
    expect(res.data[0].paidAmount).toBe(1000);
    expect(res.data[0].dueAmount).toBe(130);
    expect(res.summary.totalDue).toBe(130);
  });

  it("1c. sales, purchase and invoice report show what was returned", async () => {
    const [bill] = await mockPrisma.sale.findMany();
    const returned = [
      { ...bill, returns: [{ totalAmount: 30 }, { totalAmount: 10 }] },
    ];
    mockPrisma.sale.findMany
      .mockResolvedValueOnce(returned)
      .mockResolvedValueOnce(returned);
    const sales = await service.getSalesReport({ search: "INV" } as any);
    expect(sales.data[0].returnedAmount).toBe(40);
    expect(sales.summary.totalReturned).toBe(40);
    // Returns of exactly the listed bills
    const [args] = mockPrisma.saleReturn.aggregate.mock.lastCall as any;
    const [bills] = mockPrisma.sale.aggregate.mock.lastCall as any;
    expect(args.where).toEqual({ deletedAt: null, sale: bills.where });
    const invoices = await service.getInvoiceReport({});
    expect(invoices.data[0].returnedAmount).toBe(40);
    expect(invoices.summary.totalReturned).toBe(40);
    const purchases = await service.getPurchaseReport({});
    expect(purchases.data[0].returnedAmount).toBe(0);
    expect(purchases.summary.totalReturned).toBe(60);
  });

  it("1d. annual report shows returns in the month of the return, the sales stay as billed", async () => {
    const [sale] = await mockPrisma.sale.findMany();
    const [purchase] = await mockPrisma.purchase.findMany();
    mockPrisma.sale.findMany.mockResolvedValueOnce([
      {
        ...sale,
        saleDate: new Date(2026, 2, 31),
        grandTotal: 500,
      },
    ]);
    mockPrisma.saleReturn.findMany.mockResolvedValueOnce([
      { returnDate: new Date(2026, 2, 5), totalAmount: 30.5 },
      { returnDate: new Date(2026, 2, 31), totalAmount: 10 },
    ]);
    mockPrisma.purchaseReturn.findMany.mockResolvedValueOnce([
      { returnDate: new Date(2025, 5, 1), totalAmount: 200 },
    ]);
    // Net profit of the month: 100
    jest.spyOn(service as any, "profitRows").mockResolvedValueOnce({
      rows: [{ date: new Date(2026, 2, 31), grossProfit: 100 }],
      estimatedLines: 0,
    });
    mockPrisma.expense.findMany.mockResolvedValueOnce([]);
    mockPrisma.purchase.findMany.mockResolvedValueOnce([
      {
        ...purchase,
        purchaseDate: new Date(2025, 4, 1),
        grandTotal: 800,
      },
    ]);
    // Financial year 2025-26: April 2025 to March 2026
    const { months, summary } = await service.getAnnualReport({ year: 2025 });
    expect(mockPrisma.expense.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          expenseDate: {
            gte: new Date(2025, 3, 1),
            lte: new Date(2026, 2, 31, 23, 59, 59, 999),
          },
        }),
      }),
    );
    expect([months[0].month, months[11].month]).toEqual([
      "Apr 2025",
      "Mar 2026",
    ]);
    expect(months[11]).toMatchObject({ sales: 500, salesReturned: 40.5 });
    expect(months[1]).toMatchObject({ purchases: 800, purchasesReturned: 0 });
    expect(months[2]).toMatchObject({ purchases: 0, purchasesReturned: 200 });
    expect(summary).toMatchObject({
      yearLabel: "2025-26",
      totalTurnover: 500,
      totalSalesReturned: 40.5,
      totalPurchases: 800,
      totalPurchasesReturned: 200,
    });
    // 100 on 500 - 40.5
    expect(months[11].margin).toBe(21.8);
    expect(summary.avgNetMargin).toBe(21.8);
    const [args] = mockPrisma.purchaseReturn.findMany.mock.lastCall as any;
    expect(args.where).toMatchObject({
      deletedAt: null,
      returnDate: {
        gte: new Date(2025, 3, 1),
        lte: new Date(2026, 2, 31, 23, 59, 59, 999),
      },
    });
  });

  it("1e. a return lowers the profit of the year of the return, not of the bill", async () => {
    const day = (text: string) => new Date(`${text}T12:00:00`);
    const bill = {
      id: 1n,
      invoiceNumber: "S1/25-26/00001",
      saleDate: day("2026-03-20"),
      grandTotal: 236,
      taxTotal: 36,
      items: [
        // Two lines of one product: a piece cost 55 on average
        { productId: 7n, quantity: 1, baseQuantity: 1, costAmount: 50 },
        { productId: 7n, quantity: 1, baseQuantity: 1, costAmount: 60 },
      ],
    };
    const back = {
      returnDate: day("2026-05-10"),
      totalAmount: 118,
      taxTotal: 18,
      items: [{ productId: 7n, quantity: 1, baseQuantity: 1 }],
      sale: bill,
    };
    const inside = (range: any, date: Date) =>
      !range || (date >= range.gte && date <= range.lte);
    const db = {
      sale: {
        findMany: async ({ where }: any) =>
          inside(where.saleDate, bill.saleDate) ? [bill] : [],
      },
      saleReturn: {
        findMany: async ({ where }: any) =>
          inside(where.returnDate, back.returnDate) ? [back] : [],
      },
      expense: { aggregate: async () => ({ _sum: { amount: 0 } }) },
      income: { aggregate: async () => ({ _sum: { amount: 0 } }) },
    };
    const profit = async (startDate?: string, endDate?: string) =>
      (
        await new ReportsService(db as any).getProfitReport({
          startDate,
          endDate,
        } as any)
      ).summary;
    expect(await profit("2025-04-01", "2026-03-31")).toMatchObject({
      totalRevenue: 200,
      totalReturns: 0,
      costOfGoodsSold: 110,
      grossProfit: 90,
    });
    expect(await profit("2026-04-01", "2027-03-31")).toMatchObject({
      totalRevenue: -100,
      totalReturns: 100,
      costOfGoodsSold: -55,
      grossProfit: -45,
    });
    expect((await profit()).grossProfit).toBe(45);
  });

  it("1b. should count only completed bills unless a status is asked for", async () => {
    await service.getSalesReport({});
    let [args] = mockPrisma.sale.aggregate.mock.lastCall as any;
    expect(args.where.status.in).toContain("Completed");
    expect(args.where.status.in).not.toContain("Pending");
    await service.getSalesReport({ status: "Pending" } as any);
    [args] = mockPrisma.sale.aggregate.mock.lastCall as any;
    expect(args.where.status).toBe("Pending");
  });

  it("2. should return purchase report", async () => {
    const res = await service.getPurchaseReport({});
    expect(res.summary.totalPurchasesCount).toBe(3);
    expect(res.summary.totalGrandTotal).toBe(944);
    expect(res.data.length).toBe(1);
  });

  it("3. should return profit report", async () => {
    mockPrisma.saleReturn.findMany.mockResolvedValueOnce([]);
    const res = await service.getProfitReport({});
    // revenue excludes the 180 of tax collected (audit RPT-01)
    expect(res.summary.totalRevenue).toBe(950);
    expect(res.summary.taxCollected).toBe(180);
    expect(res.summary.costOfGoodsSold).toBe(600);
    expect(res.summary.grossProfit).toBeDefined();
    expect(res.summary.netProfit).toBeDefined();
  });

  it("3b. net profit = gross profit + other income - expenses", async () => {
    mockPrisma.saleReturn.findMany.mockResolvedValueOnce([]);
    const { summary } = await service.getProfitReport({});
    expect(summary.otherIncome).toBeGreaterThan(0);
    expect(summary.netProfit).toBeCloseTo(
      summary.grossProfit + summary.otherIncome - summary.totalExpenses,
      2,
    );
  });

  it("3c. product report: without tax, less returns, totals over all pages", async () => {
    const product = { averageCost: 80, prices: [], stockBalances: [] };
    const line = {
      deletedAt: null,
      quantity: 10,
      baseQuantity: 10,
      productUnit: null,
      product,
    };
    const db = {
      product: {
        count: async () => 2,
        // Page 1 shows only the first of the two products
        findMany: async () => [{ ...product, id: 1n, name: "Rice" }],
      },
      saleItem: {
        findMany: async () => [
          {
            ...line,
            saleId: 1n,
            productId: 1n,
            total: 1180,
            taxAmount: 180,
            costAmount: 700,
          },
          {
            ...line,
            saleId: 1n,
            productId: 2n,
            total: 1000,
            taxAmount: 0,
            costAmount: null,
          },
        ],
      },
      saleReturnItem: {
        findMany: async () => [
          {
            productId: 1n,
            quantity: 1,
            baseQuantity: 1,
            total: 118,
            taxAmount: 18,
            // Its bill can be older than the period of the report
            saleReturn: {
              sale: {
                items: [
                  { ...line, productId: 1n, costAmount: 700 },
                  { ...line, productId: 2n, costAmount: 1 },
                ],
              },
            },
          },
        ],
      },
    };
    const res = await new ReportsService(db as any).getProductReport({
      page: 1,
      limit: 1,
    } as any);
    expect(res.data).toHaveLength(1);
    expect(res.data[0]).toMatchObject({
      unitsSold: 9,
      revenue: 900,
      cost: 630,
      profit: 270,
      margin: 30,
    });
    expect(res.summary).toMatchObject({
      totalUnitsSold: 19,
      totalRevenue: 1900,
      totalCost: 1430,
      totalProfit: 470,
    });
  });

  it("4. should return stock report", async () => {
    const res = await service.getStockReport({});
    expect(res.summary.totalQuantity).toBe(150);
    expect(res.data.length).toBe(1);
    expect(res.data[0].productName).toBe("Product 1");
  });

  it("4b. stock report lists products that never had stock, as out of stock", async () => {
    const product = (id: number, name: string) => ({
      id,
      name,
      purchasePrice: 10,
      lowStockLevel: null,
      prices: [],
    });
    const db = {
      stockBalance: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { quantity: 50 } }),
        count: jest.fn().mockResolvedValue(1),
        findMany: jest.fn().mockResolvedValue([
          {
            id: 1,
            productId: 1,
            quantity: 50,
            warehouse: { name: "Main" },
            product: product(1, "Rice"),
          },
        ]),
      },
      product: {
        count: jest.fn().mockResolvedValue(1),
        findMany: jest.fn().mockResolvedValue([product(2, "Soap")]),
      },
    };
    const res = await new ReportsService(db as any).getStockReport({} as any);
    expect(res.summary).toMatchObject({
      totalRecords: 2,
      totalQuantity: 50,
      lowStockCount: 1,
    });
    expect(res.data.map((r: any) => [r.productName, r.quantity])).toEqual([
      ["Rice", 50],
      ["Soap", 0],
    ]);
    expect(res.data[1].status).toBe("OUT_OF_STOCK");
  });

  it("5. should return stock ledger", async () => {
    const res = await service.getStockLedger({});
    expect(res.summary.totalTransactions).toBe(4);
    expect(res.data.length).toBe(1);
    expect(res.data[0].transactionType).toBe("PURCHASE");
  });

  it("6. should return customer outstanding", async () => {
    const res = await service.getCustomerOutstanding({});
    expect(res.summary.totalCustomers).toBe(1);
    expect(res.summary.totalOutstanding).toBe(300); // 1000 billed - 600 paid - 100 returned = 300
    expect(res.data[0].outstandingBalance).toBe(300);
    expect(res.data[0].totalReturned).toBe(100);
    expect(res.summary.totalReturned).toBe(100);
  });

  it("6b. returns count on the day of the return, listed for one customer", async () => {
    const res: any = await service.getCustomerOutstanding({
      customerId: "7",
      startDate: "2026-09-01",
      endDate: "2026-09-30",
    } as any);
    const [args] = mockPrisma.saleReturn.findMany.mock.lastCall as any;
    expect(args.where.returnDate).toBeDefined();
    expect(args.where.sale.customerId).toBe(7);
    expect(args.where.sale.saleDate).toBeUndefined();
    expect(res.data[0].returns).toEqual([
      expect.objectContaining({
        returnNumber: "SR-1",
        invoiceNumber: "INV-001",
        totalAmount: 100,
      }),
    ]);
  });

  it("7. should return supplier outstanding", async () => {
    const res = await service.getSupplierOutstanding({});
    expect(res.summary.totalSuppliers).toBe(1);
    expect(res.summary.totalOutstandingPayable).toBe(600); // 2000 purchased - 1200 paid - 200 returned = 600
    expect(res.data[0].outstandingBalance).toBe(600);
    expect(res.data[0].totalReturned).toBe(200);
    expect(res.summary.totalReturned).toBe(200);
  });

  it("8. should return payment report", async () => {
    const res = await service.getPaymentReport({});
    expect(res.summary.totalPaymentsCount).toBe(3);
    expect(res.summary.totalAmount).toBe(2330);
    expect(res.data[0].type).toBe("RECEIVED");
    expect(res.summary.totalReceived).toBe(1130);
    expect(res.summary.totalPaid).toBe(1200);
    // A balance correction is no money
    const [args] = mockPrisma.payment.aggregate.mock.lastCall as any;
    expect(args.where.NOT).toEqual({ paymentMethod: "adjustment" });
  });

  it("9. should return expense report", async () => {
    const res = await service.getExpenseReport({});
    expect(res.summary.totalExpenseCount).toBe(2);
    expect(res.summary.totalAmount).toBe(150);
    expect(res.summary.byCategory["Utilities"]).toBeDefined();
  });

  it("10. GST: returns take their tax back, all documents are listed", async () => {
    const day = (d: number) => new Date(2026, 9, d);
    const list = (rows: any[]) => ({ findMany: async () => rows });
    const db = {
      sale: list([
        {
          id: 1n,
          invoiceNumber: "S1",
          saleDate: day(1),
          subTotal: 1000,
          taxTotal: 180,
          grandTotal: 1180,
          customer: { name: "Ravi", gstin: null },
        },
      ]),
      saleReturn: list([
        {
          id: 1n,
          returnNumber: "R1",
          returnDate: day(3),
          subTotal: null,
          taxTotal: 18,
          totalAmount: 118,
          sale: { customer: { name: "Ravi", gstin: null } },
        },
      ]),
      purchase: list([
        {
          id: 1n,
          invoiceNumber: "P1",
          purchaseDate: day(2),
          subTotal: 800,
          taxTotal: 144,
          grandTotal: 944,
          supplier: { name: "Mill", gstin: "19AAAAA0000A1Z5" },
        },
      ]),
      purchaseReturn: list([]),
    };
    const service2 = new ReportsService(db as any);
    const res = await service2.getGstSummary({});
    expect(res.summary.outputGst).toMatchObject({
      totalTax: 162,
      taxableValue: 900,
    });
    expect(res.summary.inputGst.totalTax).toBe(144);
    expect(res.summary.netGstLiability).toBe(18);
    expect(res.data.map((d) => [d.type, d.invoiceNumber, d.totalTax])).toEqual([
      ["SALE RETURN", "R1", -18],
      ["PURCHASE", "P1", 144],
      ["SALE", "S1", 180],
    ]);
    const found = await service2.getGstSummary({ search: "mill" } as any);
    expect(found.pagination.totalRecords).toBe(1);
    expect(found.summary.netGstLiability).toBe(18);
  });

  it("11. should return daily sales report", async () => {
    const res = await service.getDailySalesReport({});
    expect(res.summary.totalInvoices).toBeGreaterThan(0);
    expect(res.data.length).toBeGreaterThan(0);
  });

  it("12. should return monthly sales report", async () => {
    const res = await service.getMonthlySalesReport({});
    expect(res.summary.totalInvoices).toBeGreaterThan(0);
    expect(res.data.length).toBeGreaterThan(0);
  });

  it("13. should return top products report", async () => {
    const res = await service.getTopProductsReport({});
    expect(res.summary.totalUniqueProductsSold).toBe(1);
    expect(res.data[0].totalRevenue).toBe(25000);
  });

  it("14. should return low stock report", async () => {
    const res = await service.getLowStockReport({});
    expect(res.summary.lowStockCount).toBe(1);
    expect(res.data.length).toBe(1);
    expect(res.data[0].status).toBe("LOW_STOCK");
  });

  it("15. trial balance: debits equal credits with advances, returns and corrections", async () => {
    const sum = (amount: number) => ({ _sum: { amount } });
    const db: any = {
      customer: {
        findMany: async () => [{ id: 1, openingBalance: 50 }],
      },
      supplier: { findMany: async () => [] },
      sale: {
        groupBy: async () => [
          { customerId: 1, _sum: { grandTotal: 1000 } },
          { customerId: 2, _sum: { grandTotal: 300 } },
          { customerId: null, _sum: { grandTotal: 80 } },
        ],
      },
      purchase: {
        groupBy: async () => [{ supplierId: 9, _sum: { grandTotal: 700 } }],
      },
      saleReturn: {
        findMany: async () => [{ totalAmount: 100, sale: { customerId: 1 } }],
      },
      purchaseReturn: {
        findMany: async () => [
          { totalAmount: 40, purchase: { supplierId: 9 } },
        ],
      },
      payment: {
        groupBy: async () => [
          {
            type: "receive",
            customerId: 1,
            paymentMethod: "cash",
            ...sum(600),
          },
          { type: "receive", customerId: 2, paymentMethod: "upi", ...sum(500) },
          {
            type: "receive",
            customerId: null,
            paymentMethod: "cash",
            ...sum(80),
          },
          {
            type: "pay",
            customerId: 1,
            paymentMethod: "adjustment",
            ...sum(25),
          },
          { type: "pay", supplierId: 9, paymentMethod: "cash", ...sum(900) },
        ],
      },
      expense: { aggregate: async () => sum(30) },
      income: { aggregate: async () => sum(10) },
      bankAccount: {
        aggregate: async () => ({ _sum: { openingBalance: 1000 } }),
      },
    };
    const res = await new ReportsService(db).getTrialBalance({});
    const row = (code: string) => res.data.find((r) => r.accountCode === code)!;
    expect(row("1001").debit).toBe(1260); // 1000 + 1180 - 900 + 10 - 30
    expect(row("1002").debit).toBe(375); // 50 + 1000 - 100 - 600 + 25
    expect(row("2002").credit).toBe(200); // 500 paid on 300
    expect(row("1004").debit).toBe(240); // 900 paid on 700 - 40
    expect(row("3001").credit).toBe(1075); // bank 1000 + customer 50 + correction 25
    expect(res.summary.isBalanced).toBe(true);
  });
});
