import { Injectable, Logger } from "@nestjs/common";
import {
  lineBaseQuantity,
  POSTED_STATUS_VALUES,
  stockUnitCost,
} from "../inventory/stock-ledger.helper";
import { stockOnDay } from "../inventory/stock-on-day.helper";
import {
  financialYearLabel,
  financialYearOf,
  financialYearRange,
} from "../../common/financial-year";
import { splitTax } from "../../common/gst";
import { PrismaService } from "../../infrastructure/data-access/prisma/prisma.service";
import { ReportFiltersDto } from "./dto/report-filters.dto";

@Injectable()
export class ReportsService {
  private readonly logger = new Logger(ReportsService.name);

  constructor(private readonly prisma: PrismaService) {}

  // ==========================================
  // HELPER METHODS
  // ==========================================

  private parseDateRange(startDate?: string, endDate?: string) {
    if (!startDate && !endDate) return undefined;
    const filter: { gte?: Date; lte?: Date } = {};
    if (startDate) {
      const s = new Date(startDate);
      if (!isNaN(s.getTime())) {
        s.setHours(0, 0, 0, 0);
        filter.gte = s;
      }
    }
    if (endDate) {
      const e = new Date(endDate);
      if (!isNaN(e.getTime())) {
        e.setHours(23, 59, 59, 999);
        filter.lte = e;
      }
    }
    return Object.keys(filter).length > 0 ? filter : undefined;
  }

  /**
   * Bills that count: completed / received ones, the same rule as stock and the ledgers
   * (audit SAL-08). A pending, ordered or cancelled bill is only listed when asked for.
   */
  private billStatus(filters: ReportFiltersDto) {
    return filters.status || { in: POSTED_STATUS_VALUES };
  }

  /** Real money only: a balance correction is stored as a payment but no cash moved. */
  private readonly realMoney = { NOT: { paymentMethod: "adjustment" } };

  /** Calendar day in local time, the same day the date filters use. */
  private localDay(date: Date): string {
    const d = new Date(date);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  private sumReturns(returns?: { totalAmount: any }[]): number {
    return Number(
      (returns || [])
        .reduce((sum, r) => sum + this.toNumber(r.totalAmount), 0)
        .toFixed(2),
    );
  }

  /** What was open with one customer or supplier before the first day of a statement. */
  private async balanceBefore(
    party: "customer" | "supplier",
    id: number,
    startDate?: string,
  ): Promise<number> {
    const start = this.parseDateRange(startDate)?.gte;
    if (!start) return 0;
    const before = { lt: start };
    const live = { deletedAt: null };
    const posted = { ...live, status: { in: POSTED_STATUS_VALUES } };
    const _sum = { totalAmount: true } as const;
    const [bills, returns, payments] = await Promise.all([
      party === "customer"
        ? this.prisma.sale.aggregate({
            where: { ...posted, customerId: id, saleDate: before },
            _sum: { grandTotal: true },
          })
        : this.prisma.purchase.aggregate({
            where: { ...posted, supplierId: id, purchaseDate: before },
            _sum: { grandTotal: true },
          }),
      party === "customer"
        ? this.prisma.saleReturn.aggregate({
            where: {
              ...live,
              returnDate: before,
              sale: { ...posted, customerId: id },
            },
            _sum,
          })
        : this.prisma.purchaseReturn.aggregate({
            where: {
              ...live,
              returnDate: before,
              purchase: { ...posted, supplierId: id },
            },
            _sum,
          }),
      this.prisma.payment.groupBy({
        by: ["type"],
        where: { ...live, [`${party}Id`]: id, paymentDate: before },
        _sum: { amount: true },
      }),
    ]);
    // Money from a customer and money to a supplier lower what is open
    const paid = payments.reduce(
      (sum, p) =>
        sum +
        this.toNumber(p._sum.amount) *
          (this.isMoneyIn(p.type) === (party === "customer") ? 1 : -1),
      0,
    );
    return Number(
      (
        this.toNumber(bills._sum.grandTotal) -
        this.toNumber(returns._sum.totalAmount) -
        paid
      ).toFixed(2),
    );
  }

  /** End of the period when it is over: reports of today's state then show that day. */
  private pastDay(endDate?: string): Date | null {
    const end = this.parseDateRange(undefined, endDate)?.lte;
    return end && end < new Date() ? end : null;
  }

  private isMoneyIn(type?: string | null): boolean {
    return ["receive", "received"].includes((type || "receive").toLowerCase());
  }

  private getPagination(pageParam?: number, limitParam?: number) {
    const page = Math.max(1, Number(pageParam) || 1);
    const limit = Math.max(1, Math.min(10000, Number(limitParam) || 10));
    const skip = (page - 1) * limit;
    return { page, limit, skip };
  }

  private toNumber(val: any, decimals = 2): number {
    if (val === null || val === undefined) return 0;
    const num =
      typeof val === "object" && "toNumber" in val
        ? val.toNumber()
        : Number(val);
    return isNaN(num) ? 0 : Number(num.toFixed(decimals));
  }

  // ==========================================
  // 1. SALES REPORT
  // ==========================================
  async getSalesReport(filters: ReportFiltersDto) {
    const { page, limit, skip } = this.getPagination(
      filters.page,
      filters.limit,
    );
    const dateRange = this.parseDateRange(filters.startDate, filters.endDate);

    const where: any = {
      deletedAt: null,
      ...(dateRange && { saleDate: dateRange }),
      ...(filters.branchId && { branchId: filters.branchId }),
      ...(filters.warehouseId && { warehouseId: filters.warehouseId }),
      ...(filters.customerId && { customerId: filters.customerId }),
      status: this.billStatus(filters),
      ...(filters.search && {
        OR: [
          { invoiceNumber: { contains: filters.search } },
          { customer: { name: { contains: filters.search } } },
        ],
      }),
    };

    // Database Aggregation
    const [returned, aggregate, totalRecords, sales] = await Promise.all([
      // All returns of the listed bills, so that total - returned - paid = due
      this.prisma.saleReturn.aggregate({
        where: { deletedAt: null, sale: where },
        _sum: { totalAmount: true },
      }),
      this.prisma.sale.aggregate({
        where,
        _count: { id: true },
        _sum: {
          subTotal: true,
          taxTotal: true,
          discountTotal: true,
          grandTotal: true,
          paid: true,
          due: true,
        },
      }),
      this.prisma.sale.count({ where }),
      this.prisma.sale.findMany({
        where,
        skip,
        take: limit,
        orderBy: { saleDate: filters.sortOrder === "asc" ? "asc" : "desc" },
        include: {
          customer: {
            select: { id: true, name: true, phone: true, email: true },
          },
          branch: { select: { id: true, name: true } },
          warehouse: { select: { id: true, name: true } },
          payments: {
            where: { deletedAt: null, payment: this.realMoney },
            select: { payment: { select: { paymentMethod: true } } },
            take: 1,
          },
          returns: {
            where: { deletedAt: null },
            select: { totalAmount: true },
          },
          _count: { select: { items: true } },
        },
      }),
    ]);

    const formattedData = sales.map((sale) => {
      // What was applied to this bill; one payment can cover several bills
      const paidAmount = this.toNumber(sale.paid);
      const grandTotal = this.toNumber(sale.grandTotal);
      const dueAmount = this.toNumber(sale.due);
      const paymentStatus = sale.paymentStatus || "Unpaid";
      return {
        id: sale.id,
        invoiceNumber: sale.invoiceNumber,
        saleDate: sale.saleDate,
        customerName: sale.customer?.name || "Walk-in Customer",
        customerPhone: sale.customer?.phone || "",
        customerId: sale.customer?.id || sale.customerId || null,
        branchName: sale.branch?.name || "",
        warehouseName: sale.warehouse?.name || "",
        itemCount: sale._count.items,
        status: sale.status,
        paymentStatus,
        paymentMethod: sale.payments?.[0]?.payment?.paymentMethod || "-",
        subTotal: this.toNumber(sale.subTotal),
        taxTotal: this.toNumber(sale.taxTotal),
        discountTotal: this.toNumber(sale.discountTotal),
        grandTotal,
        returnedAmount: this.sumReturns(sale.returns),
        paidAmount,
        dueAmount,
      };
    });

    return {
      summary: {
        totalSalesCount: aggregate._count.id,
        totalSubTotal: this.toNumber(aggregate._sum.subTotal),
        totalTaxTotal: this.toNumber(aggregate._sum.taxTotal),
        totalDiscountTotal: this.toNumber(aggregate._sum.discountTotal),
        totalGrandTotal: this.toNumber(aggregate._sum.grandTotal),
        totalReturned: this.toNumber(returned._sum.totalAmount),
        totalPaid: this.toNumber(aggregate._sum.paid),
        totalDue: this.toNumber(aggregate._sum.due),
      },
      pagination: {
        page,
        limit,
        totalPages: Math.ceil(totalRecords / limit),
        totalRecords,
      },
      data: formattedData,
    };
  }

  // ==========================================
  // 2. PURCHASE REPORT
  // ==========================================
  async getPurchaseReport(filters: ReportFiltersDto) {
    const { page, limit, skip } = this.getPagination(
      filters.page,
      filters.limit,
    );
    const dateRange = this.parseDateRange(filters.startDate, filters.endDate);

    const where: any = {
      deletedAt: null,
      ...(dateRange && { purchaseDate: dateRange }),
      ...(filters.branchId && { branchId: filters.branchId }),
      ...(filters.warehouseId && { warehouseId: filters.warehouseId }),
      ...(filters.supplierId && { supplierId: filters.supplierId }),
      status: this.billStatus(filters),
      ...(filters.search && {
        OR: [
          { invoiceNumber: { contains: filters.search } },
          { supplier: { name: { contains: filters.search } } },
        ],
      }),
    };

    const [returned, aggregate, totalRecords, purchases] = await Promise.all([
      // All returns of the listed bills, so that total - returned - paid = due
      this.prisma.purchaseReturn.aggregate({
        where: { deletedAt: null, purchase: where },
        _sum: { totalAmount: true },
      }),
      this.prisma.purchase.aggregate({
        where,
        _count: { id: true },
        _sum: {
          subTotal: true,
          taxTotal: true,
          discountTotal: true,
          grandTotal: true,
          paid: true,
          due: true,
        },
      }),
      this.prisma.purchase.count({ where }),
      this.prisma.purchase.findMany({
        where,
        skip,
        take: limit,
        orderBy: { purchaseDate: filters.sortOrder === "asc" ? "asc" : "desc" },
        include: {
          supplier: { select: { id: true, name: true, phone: true } },
          branch: { select: { id: true, name: true } },
          warehouse: { select: { id: true, name: true } },
          returns: {
            where: { deletedAt: null },
            select: { totalAmount: true },
          },
          _count: { select: { items: true } },
        },
      }),
    ]);

    const formattedData = purchases.map((purchase) => {
      // What was applied to this bill; one payment can cover several bills
      const paidAmount = this.toNumber(purchase.paid);
      const grandTotal = this.toNumber(purchase.grandTotal);
      const dueAmount = this.toNumber(purchase.due);
      const paymentStatus = purchase.paymentStatus || "Unpaid";
      return {
        id: purchase.id,
        invoiceNumber: purchase.invoiceNumber,
        purchaseDate: purchase.purchaseDate,
        supplierName: purchase.supplier?.name || "Supplier",
        supplierPhone: purchase.supplier?.phone || "",
        supplierId: purchase.supplier?.id || purchase.supplierId || null,
        branchName: purchase.branch?.name || "",
        warehouseName: purchase.warehouse?.name || "",
        itemCount: purchase._count.items,
        status: purchase.status,
        paymentStatus,
        subTotal: this.toNumber(purchase.subTotal),
        taxTotal: this.toNumber(purchase.taxTotal),
        discountTotal: this.toNumber(purchase.discountTotal),
        grandTotal,
        returnedAmount: this.sumReturns(purchase.returns),
        paidAmount,
        dueAmount,
      };
    });

    return {
      summary: {
        totalPurchasesCount: aggregate._count.id,
        totalSubTotal: this.toNumber(aggregate._sum.subTotal),
        totalTaxTotal: this.toNumber(aggregate._sum.taxTotal),
        totalDiscountTotal: this.toNumber(aggregate._sum.discountTotal),
        totalGrandTotal: this.toNumber(aggregate._sum.grandTotal),
        totalReturned: this.toNumber(returned._sum.totalAmount),
        totalPaid: this.toNumber(aggregate._sum.paid),
        totalDue: this.toNumber(aggregate._sum.due),
      },
      pagination: {
        page,
        limit,
        totalPages: Math.ceil(totalRecords / limit),
        totalRecords,
      },
      data: formattedData,
    };
  }

  // ==========================================
  // 3. PROFIT REPORT
  // ==========================================
  /**
   * Revenue without tax, cost of goods and gross profit of each sale, and a row that takes them back
   * for each return. A return counts on the day of the return, so a closed year stays as it was.
   */
  private async profitRows(billWhere: any, dateRange?: any) {
    // Only what is used: a year of a busy shop has many thousand lines
    const select = {
      id: true,
      invoiceNumber: true,
      saleDate: true,
      grandTotal: true,
      taxTotal: true,
      customer: { select: { name: true } },
      items: {
        where: { deletedAt: null as Date | null },
        select: {
          productId: true,
          quantity: true,
          unitPrice: true,
          costAmount: true,
          baseQuantity: true,
          unitType: true,
          conversionRate: true,
          productUnit: { select: { conversionFactor: true } },
          product: {
            select: {
              averageCost: true,
              purchasePrice: true,
              prices: { select: { priceType: true, price: true } },
            },
          },
        },
      },
    };
    const [allSales, allReturns] = await Promise.all([
      this.prisma.sale.findMany({
        where: { ...billWhere, ...(dateRange && { saleDate: dateRange }) },
        orderBy: { saleDate: "desc" },
        select,
      }),
      this.prisma.saleReturn.findMany({
        where: {
          deletedAt: null,
          sale: billWhere,
          ...(dateRange && { returnDate: dateRange }),
        },
        orderBy: { returnDate: "desc" },
        include: {
          items: { where: { deletedAt: null } },
          // The goods come back at the cost they were sold with
          sale: { select },
        },
      }),
    ]);

    // Legacy estimate for lines sold before cost was stored on the line
    const estimateLineCost = (item: any): number => {
      const qty = this.toNumber(item.quantity, 4);
      const purchasePrice =
        item.product?.averageCost ||
        item.product?.purchasePrice ||
        item.product?.prices?.find((p: any) => p.priceType === "PURCHASE")
          ?.price;
      let unitCost = purchasePrice
        ? this.toNumber(purchasePrice)
        : this.toNumber(item.unitPrice) * 0.7;
      if (item.productUnit && item.productUnit.conversionFactor) {
        const factor = Number(item.productUnit.conversionFactor);
        if (factor > 0 && factor !== 1) unitCost = unitCost * factor;
      }
      return qty * unitCost;
    };
    // Stored cost of goods (baseQuantity x average cost at the time of sale) when available
    const lineCost = (item: any): number =>
      item.costAmount !== null && item.costAmount !== undefined
        ? Number(item.costAmount)
        : estimateLineCost(item);

    const row = (
      sale: any,
      date: Date,
      amounts: { revenue: number; cost: number; tax: number; returns: number },
    ) => {
      const revenue = Number(amounts.revenue.toFixed(2));
      const estimatedCost = Number(amounts.cost.toFixed(2));
      const grossProfit = Number((revenue - estimatedCost).toFixed(2));
      return {
        id: sale.id,
        invoiceNumber: sale.invoiceNumber,
        date,
        customerName: sale.customer?.name || "Walk-in",
        revenue,
        taxCollected: amounts.tax,
        returns: Number(amounts.returns.toFixed(2)),
        estimatedCost,
        grossProfit,
        profitMargin:
          revenue > 0 ? Number(((grossProfit / revenue) * 100).toFixed(2)) : 0,
      };
    };

    let estimatedLines = 0;
    const saleRows = allSales.map((sale: any) => {
      let cost = 0;
      for (const item of sale.items) {
        if (item.costAmount === null || item.costAmount === undefined)
          estimatedLines++;
        cost += lineCost(item);
      }
      // Revenue excludes tax collected for the government
      const tax = this.toNumber(sale.taxTotal);
      const revenue = this.toNumber(sale.grandTotal) - tax;
      return row(sale, sale.saleDate, { revenue, cost, tax, returns: 0 });
    });

    // Returns reduce both revenue (net of their tax) and cost of goods
    const returnRows = allReturns.map((r: any) => {
      const returns = this.toNumber(r.totalAmount) - this.toNumber(r.taxTotal);
      const cost = r.items.reduce(
        (sum: number, item: any) =>
          sum + this.returnedCost(item, r.sale.items, lineCost),
        0,
      );
      return row(r.sale, r.returnDate, {
        revenue: -returns,
        cost: -cost,
        tax: 0,
        returns,
      });
    });

    const rows = [...saleRows, ...returnRows].sort(
      (a, b) => new Date(b.date).getTime() - new Date(a.date).getTime(),
    );
    return { rows, estimatedLines };
  }

  /** Cost of a returned line: what the same product cost on its bill. */
  private returnedCost(
    returned: any,
    billItems: any[],
    lineCost: (item: any) => number,
  ): number {
    const sold = billItems.filter(
      (i) => i.productId.toString() === returned.productId.toString(),
    );
    const base = sold.reduce((sum, i) => sum + lineBaseQuantity(i), 0);
    if (!(base > 0)) return 0;
    const cost = sold.reduce((sum, i) => sum + lineCost(i), 0);
    return (cost / base) * lineBaseQuantity(returned);
  }

  async getProfitReport(filters: ReportFiltersDto) {
    const { page, limit, skip } = this.getPagination(
      filters.page,
      filters.limit,
    );
    const dateRange = this.parseDateRange(filters.startDate, filters.endDate);

    // Only posted sales are revenue (audit RPT-01 / SAL-08)
    const billWhere: any = {
      deletedAt: null,
      status: { in: POSTED_STATUS_VALUES },
      ...(filters.branchId && { branchId: filters.branchId }),
      ...(filters.warehouseId && { warehouseId: filters.warehouseId }),
    };

    const expenseWhere: any = {
      deletedAt: null,
      ...(dateRange && { expenseDate: dateRange }),
      ...(filters.branchId && { branchId: filters.branchId }),
    };

    const [{ rows, estimatedLines }, expensesAgg, incomesAgg] =
      await Promise.all([
        this.profitRows(billWhere, dateRange),
        this.prisma.expense.aggregate({
          where: expenseWhere,
          _sum: { amount: true },
        }),
        this.prisma.income.aggregate({
          where: {
            deletedAt: null,
            ...(dateRange && { incomeDate: dateRange }),
            ...(filters.branchId && { branchId: filters.branchId }),
          },
          _sum: { amount: true },
        }),
      ]);

    const totalRevenue = Number(
      rows.reduce((a, r) => a + r.revenue, 0).toFixed(2),
    );
    const totalCOGS = Number(
      rows.reduce((a, r) => a + r.estimatedCost, 0).toFixed(2),
    );
    const grossProfit = Number((totalRevenue - totalCOGS).toFixed(2));
    const totalExpenses = this.toNumber(expensesAgg._sum.amount);
    const otherIncome = this.toNumber(incomesAgg._sum.amount);
    const netProfit = Number(
      (grossProfit + otherIncome - totalExpenses).toFixed(2),
    );

    return {
      summary: {
        totalRevenue,
        taxCollected: Number(
          rows.reduce((a, r) => a + r.taxCollected, 0).toFixed(2),
        ),
        totalReturns: Number(
          rows.reduce((a, r) => a + r.returns, 0).toFixed(2),
        ),
        costOfGoodsSold: totalCOGS,
        estimatedCostLines: estimatedLines,
        grossProfit,
        grossProfitMargin:
          totalRevenue > 0
            ? Number(((grossProfit / totalRevenue) * 100).toFixed(2))
            : 0,
        otherIncome,
        totalExpenses,
        netProfit,
        netProfitMargin:
          totalRevenue > 0
            ? Number(((netProfit / totalRevenue) * 100).toFixed(2))
            : 0,
      },
      pagination: {
        page,
        limit,
        totalPages: Math.ceil(rows.length / limit),
        totalRecords: rows.length,
      },
      data: rows.slice(skip, skip + limit),
    };
  }

  /** Stock balances as they are now, one page of them with all product details. */
  private async stockRowsOfNow(
    filters: ReportFiltersDto,
    productWhere: any,
    productInclude: any,
    { skip, limit }: { skip: number; limit: number },
  ) {
    const where: any = {
      ...(filters.warehouseId && { warehouseId: filters.warehouseId }),
      product: productWhere,
    };
    // Products that never had any stock: listed last with quantity 0
    const neverStockedWhere = { ...productWhere, stockBalances: { none: {} } };

    const [aggregate, balanceCount, neverStockedCount, allRows, balances] =
      await Promise.all([
        this.prisma.stockBalance.aggregate({
          where,
          _count: { id: true },
          _sum: { quantity: true },
        }),
        this.prisma.stockBalance.count({ where }),
        filters.warehouseId
          ? 0
          : this.prisma.product.count({ where: neverStockedWhere }),
        this.prisma.stockBalance.findMany({
          where,
          select: {
            quantity: true,
            product: {
              select: {
                averageCost: true,
                purchasePrice: true,
                lowStockLevel: true,
                prices: { select: { priceType: true, price: true } },
              },
            },
          },
        }),
        this.prisma.stockBalance.findMany({
          where,
          skip,
          take: limit,
          orderBy: { quantity: filters.sortOrder === "asc" ? "asc" : "desc" },
          include: {
            warehouse: { select: { id: true, name: true } },
            product: { include: productInclude },
          },
        }),
      ]);
    const totalRecords = balanceCount + neverStockedCount;
    const neverStocked =
      neverStockedCount > 0 && balances.length < limit
        ? await this.prisma.product.findMany({
            where: neverStockedWhere,
            skip: Math.max(0, skip - balanceCount),
            take: limit - balances.length,
            orderBy: { name: "asc" },
            include: productInclude,
          })
        : [];
    const rows: any[] = [
      ...balances,
      ...neverStocked.map((product) => ({
        id: -product.id,
        productId: product.id,
        quantity: 0,
        warehouse: { name: "" },
        product,
      })),
    ];

    return {
      rows,
      allRows,
      totalRecords,
      totalQuantity: this.toNumber(aggregate._sum.quantity, 4),
      neverStockedCount,
    };
  }

  /** The same for the end of a past day: quantity and average cost come from the entries up to then. */
  private async stockRowsOfDay(
    day: Date,
    filters: ReportFiltersDto,
    productWhere: any,
    productInclude: any,
    { skip, limit }: { skip: number; limit: number },
  ) {
    const [stock, products, warehouses] = await Promise.all([
      stockOnDay(this.prisma, day),
      this.prisma.product.findMany({
        where: {
          ...productWhere,
          // A product that was deleted later was still in the shop
          deletedAt: undefined,
          AND: [{ OR: [{ deletedAt: null }, { deletedAt: { gt: day } }] }],
        },
        include: productInclude,
      }),
      this.prisma.warehouse.findMany({ select: { id: true, name: true } }),
    ]);
    const nameOf = new Map(warehouses.map((w) => [w.id, w.name]));
    const allRows: any[] = products.flatMap((product: any) => {
      const own = stock.get(String(product.id));
      return [...(own?.quantity || [])]
        .filter(
          ([warehouseId, quantity]) =>
            quantity !== 0 &&
            (!filters.warehouseId ||
              warehouseId === Number(filters.warehouseId)),
        )
        .map(([warehouseId, quantity]) => ({
          id: `${product.id}-${warehouseId}`,
          productId: product.id,
          quantity,
          warehouse: { name: nameOf.get(warehouseId) || "" },
          product: {
            ...product,
            averageCost: own.unitCost,
            purchasePrice: null,
          },
        }));
    });
    const direction = filters.sortOrder === "asc" ? 1 : -1;
    allRows.sort((a, b) => direction * (a.quantity - b.quantity));
    return {
      rows: allRows.slice(skip, skip + limit),
      allRows,
      totalRecords: allRows.length,
      totalQuantity: this.toNumber(
        allRows.reduce((sum, r) => sum + r.quantity, 0),
        4,
      ),
      neverStockedCount: 0,
    };
  }

  // ==========================================
  // 4. STOCK REPORT
  // ==========================================
  async getStockReport(filters: ReportFiltersDto) {
    const { page, limit, skip } = this.getPagination(
      filters.page,
      filters.limit,
    );

    const productWhere: any = {
      deletedAt: null,
      isActive: true,
      ...(filters.productId && { id: filters.productId }),
      ...(filters.categoryId && { categoryId: filters.categoryId }),
      ...(filters.brandId && { brandId: filters.brandId }),
      ...(filters.search && {
        OR: [
          { name: { contains: filters.search } },
          { sku: { contains: filters.search } },
          { productCode: { contains: filters.search } },
        ],
      }),
    };
    const productInclude = {
      category: { select: { id: true, name: true } },
      brand: { select: { id: true, name: true } },
      baseUnit: { select: { id: true, name: true, shortName: true } },
      subUnit: { select: { id: true, name: true, multiplier: true } },
      prices: true,
    };
    // A period that is over shows the stock at its end, any other the stock of now
    const day = this.pastDay(filters.endDate);
    const paging = { skip, limit };
    const { rows, allRows, totalRecords, totalQuantity, neverStockedCount } =
      day
        ? await this.stockRowsOfDay(
            day,
            filters,
            productWhere,
            productInclude,
            paging,
          )
        : await this.stockRowsOfNow(
            filters,
            productWhere,
            productInclude,
            paging,
          );

    const unitCostOf = (product: any) =>
      this.toNumber(
        stockUnitCost(product) ??
          product?.prices?.find((p: any) => p.priceType === "PURCHASE")?.price,
        4,
      );
    const valueOf = (row: any) =>
      Number(
        (this.toNumber(row.quantity, 4) * unitCostOf(row.product)).toFixed(2),
      );
    // Every matching row, not only the page that is shown
    const estimatedStockValue = allRows.reduce((sum, b) => sum + valueOf(b), 0);
    const lowLevelOf = (product: any) =>
      product.lowStockLevel ? this.toNumber(product.lowStockLevel, 4) : 5;
    const lowStockCount =
      neverStockedCount +
      allRows.filter(
        (b) => this.toNumber(b.quantity, 4) <= lowLevelOf(b.product),
      ).length;

    const formattedData = rows.map((b) => {
      const quantity = this.toNumber(b.quantity, 4);
      const unitCost = unitCostOf(b.product);
      const stockValue = valueOf(b);

      const baseUnitName =
        b.product.baseUnit?.shortName || b.product.baseUnit?.name || "Unit";
      const subUnitName = b.product.subUnit?.name || "";
      const conversionRate = b.product.conversionRate
        ? this.toNumber(b.product.conversionRate)
        : b.product.subUnit?.multiplier || 1;
      const subUnitQuantity = Number((quantity * conversionRate).toFixed(2));
      const formattedStock = subUnitName
        ? `${quantity} ${baseUnitName} (${subUnitQuantity} ${subUnitName})`
        : `${quantity} ${baseUnitName}`;

      const lowThreshold = lowLevelOf(b.product);
      const status =
        quantity <= 0
          ? "OUT_OF_STOCK"
          : quantity <= lowThreshold
            ? "LOW_STOCK"
            : "IN_STOCK";

      return {
        id: b.id,
        productId: b.productId,
        productCode: b.product.productCode,
        productName: b.product.name,
        sku: b.product.sku,
        category: b.product.category?.name || "General",
        categoryName: b.product.category?.name || "General",
        brand: b.product.brand?.name || "",
        brandName: b.product.brand?.name || "",
        warehouseName: b.warehouse.name,
        quantity,
        unit: baseUnitName,
        subUnit: subUnitName,
        conversionRate,
        subUnitQuantity,
        formattedStock,
        unitCost,
        price: this.toNumber(b.product.retailPrice),
        stockValue,
        status,
        lowStockLevel: b.product.lowStockLevel
          ? this.toNumber(b.product.lowStockLevel, 4)
          : null,
      };
    });

    return {
      summary: {
        totalRecords,
        totalQuantity,
        estimatedStockValue: Number(estimatedStockValue.toFixed(2)),
        lowStockCount,
      },
      pagination: {
        page,
        limit,
        totalPages: Math.ceil(totalRecords / limit),
        totalRecords,
      },
      data: formattedData,
    };
  }

  // ==========================================
  // 5. STOCK LEDGER
  // ==========================================
  async getStockLedger(filters: ReportFiltersDto) {
    const { page, limit, skip } = this.getPagination(
      filters.page,
      filters.limit,
    );
    const dateRange = this.parseDateRange(filters.startDate, filters.endDate);

    const where: any = {
      ...(filters.productId && { productId: filters.productId }),
      ...(filters.warehouseId && { warehouseId: filters.warehouseId }),
      ...(filters.transactionType && {
        transactionType: filters.transactionType,
      }),
      ...(dateRange && { createdAt: dateRange }),
      ...(filters.search && {
        product: {
          OR: [
            { name: { contains: filters.search } },
            { sku: { contains: filters.search } },
          ],
        },
      }),
    };

    const [totalRecords, transactions] = await Promise.all([
      this.prisma.stockTransaction.count({ where }),
      this.prisma.stockTransaction.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: filters.sortOrder === "asc" ? "asc" : "desc" },
        include: {
          product: {
            select: { id: true, name: true, sku: true, productCode: true },
          },
          warehouse: { select: { id: true, name: true } },
          unit: { select: { id: true, name: true, shortName: true } },
        },
      }),
    ]);

    let totalIn = 0;
    let totalOut = 0;

    const formattedData = transactions.map((tx) => {
      const qty = this.toNumber(tx.baseQuantity, 4);
      const isNegative =
        [
          "SALE",
          "OUT",
          "TRANSFER_OUT",
          "RETURN_OUT",
          "ADJUSTMENT_SUB",
        ].includes(tx.transactionType.toUpperCase()) || qty < 0;

      if (isNegative) {
        totalOut += Math.abs(qty);
      } else {
        totalIn += Math.abs(qty);
      }

      return {
        id: tx.id,
        createdAt: tx.createdAt,
        productName: tx.product.name,
        productCode: tx.product.productCode,
        sku: tx.product.sku,
        warehouseName: tx.warehouse.name,
        transactionType: tx.transactionType,
        referenceId: tx.referenceId,
        quantity: qty,
        unit: tx.unit.shortName || tx.unit.name,
        direction: isNegative ? "OUT" : "IN",
      };
    });

    return {
      summary: {
        totalTransactions: totalRecords,
        totalQuantityIn: Number(totalIn.toFixed(4)),
        totalQuantityOut: Number(totalOut.toFixed(4)),
        netChange: Number((totalIn - totalOut).toFixed(4)),
      },
      pagination: {
        page,
        limit,
        totalPages: Math.ceil(totalRecords / limit),
        totalRecords,
      },
      data: formattedData,
    };
  }

  // ==========================================
  // 6. CUSTOMER OUTSTANDING
  // ==========================================
  async getCustomerOutstanding(filters: ReportFiltersDto) {
    const { page, limit, skip } = this.getPagination(
      filters.page,
      filters.limit,
    );
    const dateRange = this.parseDateRange(filters.startDate, filters.endDate);

    const where: any = {
      deletedAt: null,
      ...(filters.customerId && { id: Number(filters.customerId) }),
      ...(filters.search && {
        OR: [
          { name: { contains: filters.search } },
          { phone: { contains: filters.search } },
          { gstin: { contains: filters.search } },
        ],
      }),
    };

    const customers = await this.prisma.customer.findMany({
      where,
      include: {
        payments: {
          where: {
            deletedAt: null,
            ...this.realMoney,
            ...(dateRange && { paymentDate: dateRange }),
          },
        },
        sales: {
          where: {
            deletedAt: null,
            status: { in: POSTED_STATUS_VALUES },
            ...(dateRange && { saleDate: dateRange }),
            ...(filters.branchId && { branchId: filters.branchId }),
            ...(filters.warehouseId && { warehouseId: filters.warehouseId }),
          },
        },
      },
    });

    // By the day of the return, like the payments: the bill can be from an earlier period
    const returns = await this.prisma.saleReturn.findMany({
      where: {
        deletedAt: null,
        ...(dateRange && { returnDate: dateRange }),
        sale: {
          deletedAt: null,
          status: { in: POSTED_STATUS_VALUES },
          customerId: filters.customerId
            ? Number(filters.customerId)
            : { not: null },
          ...(filters.branchId && { branchId: filters.branchId }),
          ...(filters.warehouseId && { warehouseId: filters.warehouseId }),
        },
      },
      select: {
        id: true,
        returnNumber: true,
        returnDate: true,
        totalAmount: true,
        sale: { select: { customerId: true, invoiceNumber: true } },
      },
    });
    const openBefore = filters.customerId
      ? await this.balanceBefore(
          "customer",
          Number(filters.customerId),
          filters.startDate,
        )
      : 0;
    const returnsOf = new Map<string, typeof returns>();
    for (const r of returns) {
      const key = String(r.sale.customerId);
      returnsOf.set(key, [...(returnsOf.get(key) || []), r]);
    }

    let overallBilled = 0;
    let overallReturned = 0;
    let overallPaid = 0;
    let overallOutstanding = 0;
    let customersWithDue = 0;

    const formattedList = customers.map((customer) => {
      let totalBilled = 0;
      let totalPaid = 0;
      const partyReturns = returnsOf.get(String(customer.id)) || [];
      const totalReturned = this.sumReturns(partyReturns);

      customer.sales.forEach((sale) => {
        totalBilled += this.toNumber(sale.grandTotal);
      });
      // Each payment once, however many bills it covers; refunds given back are taken off
      customer.payments?.forEach((p) => {
        const type = (p.type || "receive").toLowerCase();
        totalPaid +=
          type === "receive"
            ? this.toNumber(p.amount)
            : -this.toNumber(p.amount);
      });

      const outstanding =
        customer.outstandingBalance !== undefined &&
        customer.outstandingBalance !== null
          ? Number(this.toNumber(customer.outstandingBalance).toFixed(2))
          : Number(
              Math.max(0, totalBilled - totalPaid - totalReturned).toFixed(2),
            );
      if (outstanding > 0) customersWithDue++;

      overallBilled += totalBilled;
      overallReturned += totalReturned;
      overallPaid += totalPaid;
      overallOutstanding += Math.max(0, outstanding);

      return {
        id: customer.id,
        customerId: customer.id,
        customerCode: `CU-${String(customer.id).padStart(3, "0")}`,
        name: customer.name,
        customerName: customer.name,
        phone: customer.phone || "",
        gstin: customer.gstin || "",
        totalSalesCount: customer.sales.length,
        totalBilled: Number(totalBilled.toFixed(2)),
        totalPaid: Number(totalPaid.toFixed(2)),
        totalReturned,
        // The single documents, for the statement of one customer
        ...(filters.customerId && {
          openingBalance: this.toNumber(customer.openingBalance),
          // First line of the statement: everything before the first day of the period
          balanceBefore: this.toNumber(
            this.toNumber(customer.openingBalance) + openBefore,
          ),
          createdAt: customer.createdAt,
          returns: partyReturns.map((r) => ({
            id: r.id,
            returnNumber: r.returnNumber,
            returnDate: r.returnDate,
            invoiceNumber: r.sale.invoiceNumber,
            totalAmount: this.toNumber(r.totalAmount),
          })),
        }),
        outstandingBalance: outstanding,
        status: outstanding > 0 ? "Overdue" : "Clear",
      };
    });

    // Sort by outstanding descending
    formattedList.sort((a, b) => b.outstandingBalance - a.outstandingBalance);

    const totalRecords = formattedList.length;
    const paginatedData = formattedList.slice(skip, skip + limit);

    return {
      summary: {
        totalCustomers: totalRecords,
        customersWithOutstanding: customersWithDue,
        totalBilled: Number(overallBilled.toFixed(2)),
        totalReturned: Number(overallReturned.toFixed(2)),
        totalPaid: Number(overallPaid.toFixed(2)),
        totalOutstanding: Number(overallOutstanding.toFixed(2)),
      },
      pagination: {
        page,
        limit,
        totalPages: Math.ceil(totalRecords / limit),
        totalRecords,
      },
      data: paginatedData,
    };
  }

  // ==========================================
  // 7. SUPPLIER OUTSTANDING
  // ==========================================
  async getSupplierOutstanding(filters: ReportFiltersDto) {
    const { page, limit, skip } = this.getPagination(
      filters.page,
      filters.limit,
    );
    const dateRange = this.parseDateRange(filters.startDate, filters.endDate);

    const where: any = {
      deletedAt: null,
      ...(filters.supplierId && { id: Number(filters.supplierId) }),
      ...(filters.search && {
        OR: [
          { name: { contains: filters.search } },
          { phone: { contains: filters.search } },
          { gstin: { contains: filters.search } },
        ],
      }),
    };

    const suppliers = await this.prisma.supplier.findMany({
      where,
      include: {
        payments: {
          where: {
            deletedAt: null,
            ...this.realMoney,
            ...(dateRange && { paymentDate: dateRange }),
          },
        },
        purchases: {
          where: {
            deletedAt: null,
            status: { in: POSTED_STATUS_VALUES },
            ...(dateRange && { purchaseDate: dateRange }),
            ...(filters.branchId && { branchId: filters.branchId }),
            ...(filters.warehouseId && { warehouseId: filters.warehouseId }),
          },
        },
      },
    });

    // By the day of the return, like the payments: the bill can be from an earlier period
    const returns = await this.prisma.purchaseReturn.findMany({
      where: {
        deletedAt: null,
        ...(dateRange && { returnDate: dateRange }),
        purchase: {
          deletedAt: null,
          status: { in: POSTED_STATUS_VALUES },
          supplierId: filters.supplierId
            ? Number(filters.supplierId)
            : { not: null },
          ...(filters.branchId && { branchId: filters.branchId }),
          ...(filters.warehouseId && { warehouseId: filters.warehouseId }),
        },
      },
      select: {
        id: true,
        returnNumber: true,
        returnDate: true,
        totalAmount: true,
        purchase: { select: { supplierId: true, invoiceNumber: true } },
      },
    });
    const openBefore = filters.supplierId
      ? await this.balanceBefore(
          "supplier",
          Number(filters.supplierId),
          filters.startDate,
        )
      : 0;
    const returnsOf = new Map<string, typeof returns>();
    for (const r of returns) {
      const key = String(r.purchase.supplierId);
      returnsOf.set(key, [...(returnsOf.get(key) || []), r]);
    }

    let overallPurchased = 0;
    let overallReturned = 0;
    let overallPaid = 0;
    let overallOutstanding = 0;
    let suppliersWithDue = 0;

    const formattedList = suppliers.map((supplier) => {
      let totalPurchased = 0;
      let totalPaid = 0;
      const partyReturns = returnsOf.get(String(supplier.id)) || [];
      const totalReturned = this.sumReturns(partyReturns);

      supplier.purchases.forEach((purchase) => {
        totalPurchased += this.toNumber(purchase.grandTotal);
      });
      // Each payment once, however many bills it covers; refunds given back are taken off
      supplier.payments?.forEach((p) => {
        const type = (p.type || "pay").toLowerCase();
        totalPaid +=
          type === "pay" ? this.toNumber(p.amount) : -this.toNumber(p.amount);
      });

      const outstanding =
        supplier.outstandingBalance !== undefined &&
        supplier.outstandingBalance !== null
          ? Number(this.toNumber(supplier.outstandingBalance).toFixed(2))
          : Number(
              Math.max(0, totalPurchased - totalPaid - totalReturned).toFixed(
                2,
              ),
            );
      if (outstanding > 0) suppliersWithDue++;

      overallPurchased += totalPurchased;
      overallReturned += totalReturned;
      overallPaid += totalPaid;
      overallOutstanding += Math.max(0, outstanding);

      return {
        id: supplier.id,
        supplierId: supplier.id,
        supplierCode: `SU-${String(supplier.id).padStart(3, "0")}`,
        name: supplier.name,
        supplierName: supplier.name,
        phone: supplier.phone || "",
        gstin: supplier.gstin || "",
        totalPurchasesCount: supplier.purchases.length,
        totalPurchased: Number(totalPurchased.toFixed(2)),
        totalPaid: Number(totalPaid.toFixed(2)),
        totalReturned,
        // The single documents, for the statement of one supplier
        ...(filters.supplierId && {
          openingBalance: this.toNumber(supplier.openingBalance),
          // First line of the statement: everything before the first day of the period
          balanceBefore: this.toNumber(
            this.toNumber(supplier.openingBalance) + openBefore,
          ),
          createdAt: supplier.createdAt,
          returns: partyReturns.map((r) => ({
            id: r.id,
            returnNumber: r.returnNumber,
            returnDate: r.returnDate,
            invoiceNumber: r.purchase.invoiceNumber,
            totalAmount: this.toNumber(r.totalAmount),
          })),
        }),
        outstandingBalance: outstanding,
        status: outstanding > 0 ? "Pending" : "Clear",
      };
    });

    formattedList.sort((a, b) => b.outstandingBalance - a.outstandingBalance);

    const totalRecords = formattedList.length;
    const paginatedData = formattedList.slice(skip, skip + limit);

    return {
      summary: {
        totalSuppliers: totalRecords,
        suppliersWithPayable: suppliersWithDue,
        totalPurchased: Number(overallPurchased.toFixed(2)),
        totalReturned: Number(overallReturned.toFixed(2)),
        totalPaid: Number(overallPaid.toFixed(2)),
        totalOutstandingPayable: Number(overallOutstanding.toFixed(2)),
      },
      pagination: {
        page,
        limit,
        totalPages: Math.ceil(totalRecords / limit),
        totalRecords,
      },
      data: paginatedData,
    };
  }

  // ==========================================
  // 8. PAYMENT REPORT
  // ==========================================
  async getPaymentReport(filters: ReportFiltersDto) {
    const { page, limit, skip } = this.getPagination(
      filters.page,
      filters.limit,
    );
    const dateRange = this.parseDateRange(filters.startDate, filters.endDate);

    const where: any = {
      deletedAt: null,
      ...this.realMoney,
      ...(dateRange && { paymentDate: dateRange }),
      ...(filters.paymentMethod && { paymentMethod: filters.paymentMethod }),
      ...(filters.search && {
        OR: [
          { referenceNumber: { contains: filters.search } },
          { paymentMethod: { contains: filters.search } },
          { customer: { name: { contains: filters.search } } },
          { supplier: { name: { contains: filters.search } } },
        ],
      }),
    };

    // Method breakdown aggregation
    const [aggregate, typeGroups, methodGroups, totalRecords, payments] =
      await Promise.all([
        this.prisma.payment.aggregate({
          where,
          _count: { id: true },
          _sum: { amount: true },
        }),
        this.prisma.payment.groupBy({
          by: ["type"],
          where,
          _sum: { amount: true },
        }),
        this.prisma.payment.groupBy({
          by: ["paymentMethod"],
          where,
          _sum: { amount: true },
          _count: { id: true },
        }),
        this.prisma.payment.count({ where }),
        this.prisma.payment.findMany({
          where,
          skip,
          take: limit,
          orderBy: {
            paymentDate: filters.sortOrder === "asc" ? "asc" : "desc",
          },
          include: {
            customer: { select: { name: true } },
            supplier: { select: { name: true } },
            salePayments: {
              where: { deletedAt: null },
              include: {
                sale: {
                  select: {
                    invoiceNumber: true,
                    customer: { select: { name: true } },
                  },
                },
              },
            },
            purchasePayments: {
              where: { deletedAt: null },
              include: {
                purchase: {
                  select: {
                    invoiceNumber: true,
                    supplier: { select: { name: true } },
                  },
                },
              },
            },
          },
        }),
      ]);

    const formattedData = payments.map((p) => {
      // An advance or a refund is on no bill, so the party and direction come from the payment
      const type = this.isMoneyIn(p.type) ? "RECEIVED" : "PAID";
      const partyName =
        p.customer?.name ||
        p.supplier?.name ||
        p.salePayments[0]?.sale?.customer?.name ||
        p.purchasePayments[0]?.purchase?.supplier?.name ||
        "Walk-in Customer";
      const invoiceNumber = [
        ...p.salePayments.map((l) => l.sale?.invoiceNumber),
        ...p.purchasePayments.map((l) => l.purchase?.invoiceNumber),
      ]
        .filter(Boolean)
        .join(", ");

      return {
        id: p.id,
        paymentDate: p.paymentDate,
        amount: this.toNumber(p.amount),
        paymentMethod: p.paymentMethod,
        referenceNumber: p.referenceNumber || "",
        type,
        partyName,
        invoiceNumber,
      };
    });

    const paymentMethodsSummary: Record<string, number> = {};
    methodGroups.forEach((g) => {
      paymentMethodsSummary[g.paymentMethod] = this.toNumber(g._sum.amount);
    });

    const totalReceived = typeGroups
      .filter((g) => this.isMoneyIn(g.type))
      .reduce((sum, g) => sum + this.toNumber(g._sum.amount), 0);
    const totalAmount = this.toNumber(aggregate._sum.amount);

    return {
      summary: {
        totalPaymentsCount: aggregate._count.id,
        totalAmount,
        totalReceived: Number(totalReceived.toFixed(2)),
        totalPaid: Number((totalAmount - totalReceived).toFixed(2)),
        byMethod: paymentMethodsSummary,
      },
      pagination: {
        page,
        limit,
        totalPages: Math.ceil(totalRecords / limit),
        totalRecords,
      },
      data: formattedData,
    };
  }

  // ==========================================
  // 9. EXPENSE REPORT
  // ==========================================
  async getExpenseReport(filters: ReportFiltersDto) {
    const { page, limit, skip } = this.getPagination(
      filters.page,
      filters.limit,
    );
    const dateRange = this.parseDateRange(filters.startDate, filters.endDate);

    const where: any = {
      deletedAt: null,
      ...(dateRange && { expenseDate: dateRange }),
      ...(filters.branchId && { branchId: filters.branchId }),
      ...(filters.userId && { userId: filters.userId }),
      ...(filters.categoryId && { category: filters.categoryId }),
      ...(filters.search && {
        OR: [
          { category: { contains: filters.search } },
          { description: { contains: filters.search } },
        ],
      }),
    };

    const [aggregate, categoryGroups, totalRecords, expenses] =
      await Promise.all([
        this.prisma.expense.aggregate({
          where,
          _count: { id: true },
          _sum: { amount: true },
          _avg: { amount: true },
        }),
        this.prisma.expense.groupBy({
          by: ["category"],
          where,
          _sum: { amount: true },
          _count: { id: true },
        }),
        this.prisma.expense.count({ where }),
        this.prisma.expense.findMany({
          where,
          skip,
          take: limit,
          orderBy: {
            expenseDate: filters.sortOrder === "asc" ? "asc" : "desc",
          },
          include: {
            branch: { select: { id: true, name: true } },
            user: { select: { id: true, fullName: true, username: true } },
          },
        }),
      ]);

    const formattedData = expenses.map((exp) => ({
      id: exp.id,
      expenseDate: exp.expenseDate,
      category: exp.category,
      amount: this.toNumber(exp.amount),
      description: exp.description || "",
      branchName: exp.branch?.name || "",
      reference: exp.reference || "",
      userName: exp.user?.fullName || exp.user?.username || "",
    }));

    const byCategory: Record<string, { total: number; count: number }> = {};
    categoryGroups.forEach((cg) => {
      byCategory[cg.category] = {
        total: this.toNumber(cg._sum.amount),
        count: cg._count.id,
      };
    });

    return {
      summary: {
        totalExpenseCount: aggregate._count.id,
        totalAmount: this.toNumber(aggregate._sum.amount),
        averageAmount: this.toNumber(aggregate._avg.amount),
        byCategory,
      },
      pagination: {
        page,
        limit,
        totalPages: Math.ceil(totalRecords / limit),
        totalRecords,
      },
      data: formattedData,
    };
  }

  // ==========================================
  // 9b. INCOME REPORT
  // ==========================================
  async getIncomeReport(filters: ReportFiltersDto) {
    const { page, limit, skip } = this.getPagination(
      filters.page,
      filters.limit,
    );
    const dateRange = this.parseDateRange(filters.startDate, filters.endDate);

    const where: any = {
      deletedAt: null,
      ...(dateRange && { incomeDate: dateRange }),
      ...(filters.branchId && { branchId: filters.branchId }),
      ...(filters.userId && { userId: filters.userId }),
      ...(filters.categoryId && { category: filters.categoryId }),
      ...(filters.search && {
        OR: [
          { category: { contains: filters.search } },
          { description: { contains: filters.search } },
          { reference: { contains: filters.search } },
        ],
      }),
    };

    const [aggregate, categoryGroups, totalRecords, incomes] =
      await Promise.all([
        this.prisma.income.aggregate({
          where,
          _count: { id: true },
          _sum: { amount: true },
          _avg: { amount: true },
        }),
        this.prisma.income.groupBy({
          by: ["category"],
          where,
          _sum: { amount: true },
          _count: { id: true },
        }),
        this.prisma.income.count({ where }),
        this.prisma.income.findMany({
          where,
          skip,
          take: limit,
          orderBy: {
            incomeDate: filters.sortOrder === "asc" ? "asc" : "desc",
          },
          include: {
            branch: { select: { id: true, name: true } },
            user: { select: { id: true, fullName: true, username: true } },
          },
        }),
      ]);

    const formattedData = incomes.map((inc) => ({
      id: inc.id,
      incomeDate: inc.incomeDate,
      category: inc.category,
      amount: this.toNumber(inc.amount),
      description: inc.description || "",
      reference: inc.reference || "",
      branchName: inc.branch?.name || "",
      userName: inc.user?.fullName || inc.user?.username || "",
    }));

    const byCategory: Record<string, { total: number; count: number }> = {};
    categoryGroups.forEach((cg) => {
      byCategory[cg.category] = {
        total: this.toNumber(cg._sum.amount),
        count: cg._count.id,
      };
    });

    return {
      summary: {
        totalIncomeCount: aggregate._count.id,
        totalAmount: this.toNumber(aggregate._sum.amount),
        averageAmount: this.toNumber(aggregate._avg.amount),
        byCategory,
      },
      pagination: {
        page,
        limit,
        totalPages: Math.ceil(totalRecords / limit),
        totalRecords,
      },
      data: formattedData,
    };
  }

  // ==========================================
  // 10. GST SUMMARY
  // ==========================================
  /** All bills and returns with tax. A return takes its tax back in the period of the return. */
  async getGstSummary(filters: ReportFiltersDto) {
    const { page, limit, skip } = this.getPagination(
      filters.page,
      filters.limit,
    );
    const range = this.parseDateRange(filters.startDate, filters.endDate);
    const branch = filters.branchId ? { branchId: filters.branchId } : {};
    const bill = {
      deletedAt: null,
      status: { in: POSTED_STATUS_VALUES },
      ...branch,
    };
    const party = { select: { name: true, gstin: true } };
    const amounts = { subTotal: true, taxTotal: true };
    const inter = { isInterState: true };

    const [sales, purchases, saleReturns, purchaseReturns] = await Promise.all([
      this.prisma.sale.findMany({
        where: { ...bill, ...(range && { saleDate: range }) } as any,
        select: {
          ...amounts,
          id: true,
          ...inter,
          invoiceNumber: true,
          saleDate: true,
          grandTotal: true,
          customer: party,
        },
      }),
      this.prisma.purchase.findMany({
        where: { ...bill, ...(range && { purchaseDate: range }) } as any,
        select: {
          ...amounts,
          id: true,
          ...inter,
          invoiceNumber: true,
          purchaseDate: true,
          grandTotal: true,
          supplier: party,
        },
      }),
      this.prisma.saleReturn.findMany({
        where: {
          deletedAt: null,
          sale: bill,
          ...(range && { returnDate: range }),
        } as any,
        select: {
          ...amounts,
          id: true,
          returnNumber: true,
          returnDate: true,
          totalAmount: true,
          sale: { select: { ...inter, customer: party } },
        },
      }),
      this.prisma.purchaseReturn.findMany({
        where: {
          deletedAt: null,
          purchase: bill,
          ...(range && { returnDate: range }),
        } as any,
        select: {
          ...amounts,
          id: true,
          returnNumber: true,
          returnDate: true,
          totalAmount: true,
          purchase: { select: { ...inter, supplier: party } },
        },
      }),
    ]);

    const row = (
      type: string,
      doc: { id: bigint; subTotal: any; taxTotal: any },
      number: string | null,
      date: Date,
      who: { name: string; gstin: string | null } | null | undefined,
      total: any,
      isInterState: boolean | undefined,
      sign = 1,
    ) => {
      const tax = this.toNumber(doc.taxTotal) * sign;
      const taxable =
        doc.subTotal === null
          ? this.toNumber(total) - this.toNumber(doc.taxTotal)
          : this.toNumber(doc.subTotal);
      return {
        id: `${type}-${doc.id}`,
        type,
        invoiceNumber: number || `#${doc.id}`,
        date,
        partyName: who?.name || "Walk-in",
        gstin: who?.gstin || "Unregistered",
        taxableValue: Number((taxable * sign).toFixed(2)),
        ...splitTax(tax, isInterState),
        totalTax: tax,
        totalAmount: this.toNumber(total) * sign,
      };
    };
    const output = [
      ...sales.map((s: any) =>
        row(
          "SALE",
          s,
          s.invoiceNumber,
          s.saleDate,
          s.customer,
          s.grandTotal,
          s.isInterState,
        ),
      ),
      ...saleReturns.map((r: any) =>
        row(
          "SALE RETURN",
          r,
          r.returnNumber,
          r.returnDate,
          r.sale?.customer,
          r.totalAmount,
          r.sale?.isInterState,
          -1,
        ),
      ),
    ];
    const input = [
      ...purchases.map((p: any) =>
        row(
          "PURCHASE",
          p,
          p.invoiceNumber,
          p.purchaseDate,
          p.supplier,
          p.grandTotal,
          p.isInterState,
        ),
      ),
      ...purchaseReturns.map((r: any) =>
        row(
          "PURCHASE RETURN",
          r,
          r.returnNumber,
          r.returnDate,
          r.purchase?.supplier,
          r.totalAmount,
          r.purchase?.isInterState,
          -1,
        ),
      ),
    ];

    const totals = (rows: typeof output) => {
      const totalTax = Number(
        rows.reduce((sum, r) => sum + r.totalTax, 0).toFixed(2),
      );
      const igst = Number(rows.reduce((sum, r) => sum + r.igst, 0).toFixed(2));
      return {
        taxableValue: Number(
          rows.reduce((sum, r) => sum + r.taxableValue, 0).toFixed(2),
        ),
        totalTax,
        ...splitTax(totalTax - igst, false),
        igst,
      };
    };
    const outputGst = totals(output);
    const inputGst = totals(input);

    const search = filters.search?.trim().toLowerCase();
    const documents = [...output, ...input]
      .filter(
        (r) =>
          !search ||
          [r.invoiceNumber, r.partyName, r.gstin].some((v) =>
            v.toLowerCase().includes(search),
          ),
      )
      .sort((a, b) => b.date.getTime() - a.date.getTime());

    return {
      summary: {
        outputGst,
        inputGst,
        netGstLiability: Number(
          (outputGst.totalTax - inputGst.totalTax).toFixed(2),
        ),
      },
      pagination: {
        page,
        limit,
        totalPages: Math.ceil(documents.length / limit),
        totalRecords: documents.length,
      },
      data: documents.slice(skip, skip + limit),
    };
  }

  // ==========================================
  // 11. DAILY SALES
  // ==========================================
  async getDailySalesReport(filters: ReportFiltersDto) {
    const { page, limit, skip } = this.getPagination(
      filters.page,
      filters.limit,
    );
    const dateRange = this.parseDateRange(filters.startDate, filters.endDate);

    const where: any = {
      deletedAt: null,
      status: { in: POSTED_STATUS_VALUES },
      ...(dateRange && { saleDate: dateRange }),
      ...(filters.branchId && { branchId: filters.branchId }),
      ...(filters.warehouseId && { warehouseId: filters.warehouseId }),
    };

    const sales = await this.prisma.sale.findMany({
      where,
      select: {
        saleDate: true,
        subTotal: true,
        taxTotal: true,
        discountTotal: true,
        grandTotal: true,
      },
      orderBy: { saleDate: "desc" },
    });

    const dayMap = new Map<
      string,
      {
        date: string;
        invoicesCount: number;
        subTotal: number;
        taxTotal: number;
        discountTotal: number;
        grandTotal: number;
      }
    >();

    sales.forEach((s) => {
      const dateKey = this.localDay(s.saleDate);
      const existing = dayMap.get(dateKey) || {
        date: dateKey,
        invoicesCount: 0,
        subTotal: 0,
        taxTotal: 0,
        discountTotal: 0,
        grandTotal: 0,
      };

      existing.invoicesCount++;
      existing.subTotal += this.toNumber(s.subTotal);
      existing.taxTotal += this.toNumber(s.taxTotal);
      existing.discountTotal += this.toNumber(s.discountTotal);
      existing.grandTotal += this.toNumber(s.grandTotal);

      dayMap.set(dateKey, existing);
    });

    const dailyList = Array.from(dayMap.values()).map((d) => ({
      ...d,
      subTotal: Number(d.subTotal.toFixed(2)),
      taxTotal: Number(d.taxTotal.toFixed(2)),
      discountTotal: Number(d.discountTotal.toFixed(2)),
      grandTotal: Number(d.grandTotal.toFixed(2)),
    }));

    // Summary calculations
    const totalDays = dailyList.length;
    const totalRevenue = dailyList.reduce((acc, d) => acc + d.grandTotal, 0);
    const totalInvoices = dailyList.reduce(
      (acc, d) => acc + d.invoicesCount,
      0,
    );
    const avgDailySales = totalDays > 0 ? totalRevenue / totalDays : 0;
    const highestSalesDay = dailyList.length
      ? dailyList.reduce(
          (max, d) => (d.grandTotal > max.grandTotal ? d : max),
          dailyList[0],
        )
      : null;

    const totalRecords = dailyList.length;
    const paginatedData = dailyList.slice(skip, skip + limit);

    return {
      summary: {
        totalDays,
        totalInvoices,
        totalRevenue: Number(totalRevenue.toFixed(2)),
        averageDailySales: Number(avgDailySales.toFixed(2)),
        highestSalesDay,
      },
      pagination: {
        page,
        limit,
        totalPages: Math.ceil(totalRecords / limit),
        totalRecords,
      },
      data: paginatedData,
    };
  }

  // ==========================================
  // 12. MONTHLY SALES
  // ==========================================
  async getMonthlySalesReport(filters: ReportFiltersDto) {
    const { page, limit, skip } = this.getPagination(
      filters.page,
      filters.limit,
    );
    const dateRange = this.parseDateRange(filters.startDate, filters.endDate);

    const where: any = {
      deletedAt: null,
      status: { in: POSTED_STATUS_VALUES },
      ...(dateRange && { saleDate: dateRange }),
      ...(filters.branchId && { branchId: filters.branchId }),
      ...(filters.warehouseId && { warehouseId: filters.warehouseId }),
    };

    const sales = await this.prisma.sale.findMany({
      where,
      select: {
        saleDate: true,
        subTotal: true,
        taxTotal: true,
        discountTotal: true,
        grandTotal: true,
      },
      orderBy: { saleDate: "desc" },
    });

    const monthMap = new Map<
      string,
      {
        month: string;
        invoicesCount: number;
        subTotal: number;
        taxTotal: number;
        discountTotal: number;
        grandTotal: number;
      }
    >();

    sales.forEach((s) => {
      const monthKey = this.localDay(s.saleDate).slice(0, 7); // YYYY-MM
      const existing = monthMap.get(monthKey) || {
        month: monthKey,
        invoicesCount: 0,
        subTotal: 0,
        taxTotal: 0,
        discountTotal: 0,
        grandTotal: 0,
      };

      existing.invoicesCount++;
      existing.subTotal += this.toNumber(s.subTotal);
      existing.taxTotal += this.toNumber(s.taxTotal);
      existing.discountTotal += this.toNumber(s.discountTotal);
      existing.grandTotal += this.toNumber(s.grandTotal);

      monthMap.set(monthKey, existing);
    });

    const monthlyList = Array.from(monthMap.values()).map((m) => ({
      ...m,
      subTotal: Number(m.subTotal.toFixed(2)),
      taxTotal: Number(m.taxTotal.toFixed(2)),
      discountTotal: Number(m.discountTotal.toFixed(2)),
      grandTotal: Number(m.grandTotal.toFixed(2)),
    }));

    const totalMonths = monthlyList.length;
    const totalRevenue = monthlyList.reduce((acc, m) => acc + m.grandTotal, 0);
    const totalInvoices = monthlyList.reduce(
      (acc, m) => acc + m.invoicesCount,
      0,
    );
    const avgMonthlySales = totalMonths > 0 ? totalRevenue / totalMonths : 0;
    const bestMonth = monthlyList.length
      ? monthlyList.reduce(
          (max, m) => (m.grandTotal > max.grandTotal ? m : max),
          monthlyList[0],
        )
      : null;

    const totalRecords = monthlyList.length;
    const paginatedData = monthlyList.slice(skip, skip + limit);

    return {
      summary: {
        totalMonths,
        totalInvoices,
        totalRevenue: Number(totalRevenue.toFixed(2)),
        averageMonthlySales: Number(avgMonthlySales.toFixed(2)),
        bestMonth,
      },
      pagination: {
        page,
        limit,
        totalPages: Math.ceil(totalRecords / limit),
        totalRecords,
      },
      data: paginatedData,
    };
  }

  // ==========================================
  // 13. TOP PRODUCTS
  // ==========================================
  async getTopProductsReport(filters: ReportFiltersDto) {
    const { page, limit, skip } = this.getPagination(
      filters.page,
      filters.limit,
    );
    const dateRange = this.parseDateRange(filters.startDate, filters.endDate);

    const saleWhere: any = {
      deletedAt: null,
      status: { in: POSTED_STATUS_VALUES },
      ...(dateRange && { saleDate: dateRange }),
      ...(filters.branchId && { branchId: filters.branchId }),
      ...(filters.warehouseId && { warehouseId: filters.warehouseId }),
    };

    // Group sale items by product ID with aggregate sums
    const grouped = await this.prisma.saleItem.groupBy({
      by: ["productId"],
      where: {
        sale: saleWhere,
        product: {
          deletedAt: null,
          ...(filters.categoryId && { categoryId: filters.categoryId }),
          ...(filters.brandId && { brandId: filters.brandId }),
        },
      },
      _sum: {
        quantity: true,
        total: true,
      },
      _count: {
        id: true,
      },
      orderBy: {
        _sum: {
          total: "desc",
        },
      },
    });

    const totalRecords = grouped.length;
    const paginatedGroups = grouped.slice(skip, skip + limit);

    const productIds = paginatedGroups.map((g) => g.productId);
    const products = await this.prisma.product.findMany({
      where: { id: { in: productIds } },
      include: {
        category: { select: { name: true } },
        brand: { select: { name: true } },
        baseUnit: { select: { shortName: true, name: true } },
      },
    });

    const productMap = new Map(products.map((p) => [p.id, p]));

    const data = paginatedGroups.map((g, idx) => {
      const product = productMap.get(g.productId);
      return {
        rank: skip + idx + 1,
        productId: g.productId,
        productCode: product?.productCode || "",
        name: product?.name || "Unknown Product",
        sku: product?.sku || "",
        category: product?.category?.name || "",
        brand: product?.brand?.name || "",
        unit: product?.baseUnit?.shortName || product?.baseUnit?.name || "",
        totalQuantitySold: this.toNumber(g._sum.quantity, 4),
        totalRevenue: this.toNumber(g._sum.total),
        orderCount: g._count.id,
      };
    });

    const totalQuantityAll = grouped.reduce(
      (acc, g) => acc + this.toNumber(g._sum.quantity, 4),
      0,
    );
    const totalRevenueAll = grouped.reduce(
      (acc, g) => acc + this.toNumber(g._sum.total),
      0,
    );

    return {
      summary: {
        totalUniqueProductsSold: totalRecords,
        totalQuantitySold: Number(totalQuantityAll.toFixed(4)),
        totalRevenue: Number(totalRevenueAll.toFixed(2)),
      },
      pagination: {
        page,
        limit,
        totalPages: Math.ceil(totalRecords / limit),
        totalRecords,
      },
      data,
    };
  }

  // ==========================================
  // 14. LOW STOCK REPORT
  // ==========================================
  async getLowStockReport(filters: ReportFiltersDto) {
    const { page, limit, skip } = this.getPagination(
      filters.page,
      filters.limit,
    );

    const where: any = {
      deletedAt: null,
      isActive: true,
      ...(filters.categoryId && { categoryId: filters.categoryId }),
      ...(filters.brandId && { brandId: filters.brandId }),
      ...(filters.search && {
        OR: [
          { name: { contains: filters.search } },
          { sku: { contains: filters.search } },
          { productCode: { contains: filters.search } },
        ],
      }),
    };

    const products = await this.prisma.product.findMany({
      where,
      include: {
        category: { select: { name: true } },
        brand: { select: { name: true } },
        baseUnit: { select: { shortName: true, name: true } },
        stockBalances: {
          where: {
            ...(filters.warehouseId && { warehouseId: filters.warehouseId }),
          },
          include: {
            warehouse: { select: { name: true } },
          },
        },
      },
    });

    let lowStockCount = 0;
    let outOfStockCount = 0;

    const alertProducts: any[] = [];

    products.forEach((p) => {
      const currentStock = p.stockBalances.reduce(
        (sum, b) => sum + this.toNumber(b.quantity, 4),
        0,
      );

      const lowStockLevel = p.lowStockLevel
        ? this.toNumber(p.lowStockLevel, 4)
        : 10;
      const reorderLevel = p.reorderLevel
        ? this.toNumber(p.reorderLevel, 4)
        : lowStockLevel;

      if (currentStock <= lowStockLevel) {
        const isOutOfStock = currentStock <= 0;
        if (isOutOfStock) {
          outOfStockCount++;
        } else {
          lowStockCount++;
        }

        alertProducts.push({
          id: p.id,
          productCode: p.productCode,
          name: p.name,
          sku: p.sku,
          category: p.category?.name || "",
          brand: p.brand?.name || "",
          unit: p.baseUnit?.shortName || p.baseUnit?.name || "",
          currentStock,
          lowStockLevel,
          reorderLevel,
          status: isOutOfStock ? "OUT_OF_STOCK" : "LOW_STOCK",
        });
      }
    });

    alertProducts.sort((a, b) => a.currentStock - b.currentStock);

    const totalRecords = alertProducts.length;
    const paginatedData = alertProducts.slice(skip, skip + limit);

    return {
      summary: {
        totalAlertProducts: totalRecords,
        lowStockCount,
        outOfStockCount,
      },
      pagination: {
        page,
        limit,
        totalPages: Math.ceil(totalRecords / limit),
        totalRecords,
      },
      data: paginatedData,
    };
  }

  // ==========================================
  // 15. BALANCE SHEET REPORT
  // ==========================================
  /** Same ledgers as the trial balance up to the end date, plus the goods in stock on that day. */
  async getBalanceSheetReport(filters: ReportFiltersDto) {
    const [ledger, stock] = await Promise.all([
      this.getTrialBalance({ ...filters, startDate: undefined }),
      this.getStockReport({
        limit: 1,
        endDate: filters.endDate,
      } as ReportFiltersDto),
    ]);
    const round = (n: number) => Number(n.toFixed(2));
    // Debit balance is plus, credit balance is minus
    const balanceOf = (code: string) => {
      const row = ledger.data.find((r) => r.accountCode === code);
      return row ? row.debit - row.credit : 0;
    };

    const cash = round(balanceOf("1001"));
    const customerDues = round(balanceOf("1002"));
    const supplierAdvances = round(balanceOf("1004"));
    const stockValue = round(stock.summary.estimatedStockValue);
    const totalAssets = round(
      cash + customerDues + supplierAdvances + stockValue,
    );
    const supplierDues = round(-balanceOf("2001"));
    const customerAdvances = round(-balanceOf("2002"));
    const totalLiabilities = round(supplierDues + customerAdvances);
    const netEquity = round(totalAssets - totalLiabilities);
    const opening = round(-balanceOf("3001"));

    const rows: [string, string, number, string][] = [
      ["ASSETS", "Cash & Bank Balances", cash, "Current Asset"],
      ["ASSETS", "Customer Dues (Receivable)", customerDues, "Current Asset"],
      [
        "ASSETS",
        "Advances Paid to Suppliers",
        supplierAdvances,
        "Current Asset",
      ],
      ["ASSETS", "Stock in Hand (at cost)", stockValue, "Current Asset"],
      ["ASSETS", "TOTAL ASSETS", totalAssets, "Total"],
      [
        "LIABILITIES",
        "Supplier Dues (Payable)",
        supplierDues,
        "Current Liability",
      ],
      [
        "LIABILITIES",
        "Advances from Customers",
        customerAdvances,
        "Current Liability",
      ],
      ["LIABILITIES", "TOTAL LIABILITIES", totalLiabilities, "Total"],
      ["EQUITY", "Opening Balances & Corrections", opening, "Equity"],
      [
        "EQUITY",
        "Profit to Date (with opening stock)",
        round(netEquity - opening),
        "Equity",
      ],
      ["EQUITY", "TOTAL EQUITY (Assets - Liabilities)", netEquity, "Total"],
    ];

    return {
      asOfDate: filters.endDate || this.localDay(new Date()),
      summary: { totalAssets, totalLiabilities, netEquity },
      data: rows.map(([category, item, amount, type]) => ({
        category,
        item,
        amount,
        type,
      })),
    };
  }

  // ==========================================
  // 15b. TRIAL BALANCE
  // ==========================================
  async getTrialBalance(filters: ReportFiltersDto) {
    const dateRange = this.parseDateRange(filters.startDate, filters.endDate);
    const live = { deletedAt: null };
    const posted = { ...live, status: { in: POSTED_STATUS_VALUES } };
    const saleWhere = { ...posted, ...(dateRange && { saleDate: dateRange }) };
    const purchaseWhere = {
      ...posted,
      ...(dateRange && { purchaseDate: dateRange }),
    };
    const returnedOn = dateRange && { returnDate: dateRange };

    const [
      customers,
      suppliers,
      sales,
      purchases,
      saleReturns,
      purchaseReturns,
      payments,
      expensesAgg,
      incomesAgg,
      banksAgg,
    ] = await Promise.all([
      this.prisma.customer.findMany({
        where: { ...live, openingBalance: { not: 0 } },
        select: { id: true, openingBalance: true },
      }),
      this.prisma.supplier.findMany({
        where: { ...live, openingBalance: { not: 0 } },
        select: { id: true, openingBalance: true },
      }),
      this.prisma.sale.groupBy({
        by: ["customerId"],
        where: saleWhere,
        _sum: { grandTotal: true },
      }),
      this.prisma.purchase.groupBy({
        by: ["supplierId"],
        where: purchaseWhere,
        _sum: { grandTotal: true },
      }),
      this.prisma.saleReturn.findMany({
        where: { ...live, ...returnedOn, sale: posted },
        select: { totalAmount: true, sale: { select: { customerId: true } } },
      }),
      this.prisma.purchaseReturn.findMany({
        where: { ...live, ...returnedOn, purchase: posted },
        select: {
          totalAmount: true,
          purchase: { select: { supplierId: true } },
        },
      }),
      this.prisma.payment.groupBy({
        by: ["type", "customerId", "supplierId", "paymentMethod"],
        where: { ...live, ...(dateRange && { paymentDate: dateRange }) },
        _sum: { amount: true },
      }),
      this.prisma.expense.aggregate({
        where: { ...live, ...(dateRange && { expenseDate: dateRange }) },
        _sum: { amount: true },
      }),
      this.prisma.income.aggregate({
        where: { ...live, ...(dateRange && { incomeDate: dateRange }) },
        _sum: { amount: true },
      }),
      this.prisma.bankAccount.aggregate({
        where: live,
        _sum: { openingBalance: true },
      }),
    ]);

    // Every entry goes to two accounts; a debit is plus, a credit is minus
    const customer = new Map<number | null, number>();
    const supplier = new Map<number | null, number>();
    const add = (
      ledger: Map<number | null, number>,
      id: number | null,
      amount: number,
    ) => ledger.set(id, (ledger.get(id) || 0) + amount);

    const expensesTotal = this.toNumber(expensesAgg._sum.amount);
    const incomesTotal = this.toNumber(incomesAgg._sum.amount);
    const bankOpening = this.toNumber(banksAgg._sum.openingBalance);
    let cash = bankOpening + incomesTotal - expensesTotal;
    let opening = -bankOpening;
    let salesTotal = 0;
    let purchasesTotal = 0;
    let saleReturnsTotal = 0;
    let purchaseReturnsTotal = 0;

    customers.forEach((c) => {
      add(customer, c.id, this.toNumber(c.openingBalance));
      opening -= this.toNumber(c.openingBalance);
    });
    suppliers.forEach((x) => {
      add(supplier, x.id, -this.toNumber(x.openingBalance));
      opening += this.toNumber(x.openingBalance);
    });
    sales.forEach((g) => {
      const total = this.toNumber(g._sum.grandTotal);
      add(customer, g.customerId, total);
      salesTotal += total;
    });
    purchases.forEach((g) => {
      const total = this.toNumber(g._sum.grandTotal);
      add(supplier, g.supplierId, -total);
      purchasesTotal += total;
    });
    saleReturns.forEach((r) => {
      const total = this.toNumber(r.totalAmount);
      add(customer, r.sale?.customerId ?? null, -total);
      saleReturnsTotal += total;
    });
    purchaseReturns.forEach((r) => {
      const total = this.toNumber(r.totalAmount);
      add(supplier, r.purchase?.supplierId ?? null, total);
      purchaseReturnsTotal += total;
    });
    payments.forEach((g) => {
      const received = this.isMoneyIn(g.type);
      const amount = this.toNumber(g._sum.amount) * (received ? 1 : -1);
      const toSupplier = g.supplierId || (!g.customerId && !received);
      if (toSupplier) add(supplier, g.supplierId, -amount);
      else add(customer, g.customerId, -amount);
      // A balance correction moves no cash, only the opening / correction account
      if (g.paymentMethod === "adjustment") opening += amount;
      else cash += amount;
    });

    const total = (
      ledger: Map<number | null, number>,
      pick: (balance: number) => number,
    ) => [...ledger.values()].reduce((sum, v) => sum + Math.max(0, pick(v)), 0);

    const row = (
      accountCode: string,
      accountName: string,
      classification: string,
      balance: number,
    ) => ({
      accountCode,
      accountName,
      classification,
      debit: balance > 0 ? Number(balance.toFixed(2)) : 0,
      credit: balance < 0 ? Number((-balance).toFixed(2)) : 0,
    });

    const rows = [
      row("1001", "Cash & Bank Balances", "Current Asset", cash),
      row(
        "1002",
        "Accounts Receivable (Customer Dues)",
        "Current Asset",
        total(customer, (v) => v),
      ),
      row(
        "1004",
        "Advances Paid to Suppliers",
        "Current Asset",
        total(supplier, (v) => v),
      ),
      row(
        "2001",
        "Accounts Payable (Supplier Dues)",
        "Current Liability",
        -total(supplier, (v) => -v),
      ),
      row(
        "2002",
        "Advances from Customers",
        "Current Liability",
        -total(customer, (v) => -v),
      ),
      row("3001", "Opening Balances & Corrections", "Equity", opening),
      row("4001", "Sales Revenue", "Revenue", -salesTotal),
      row("4002", "Other Operating Income", "Revenue", -incomesTotal),
      row("4003", "Sales Returns", "Revenue", saleReturnsTotal),
      row("5001", "Purchases & Direct Goods", "Direct Expense", purchasesTotal),
      row(
        "5002",
        "Operating Expenses (Overheads)",
        "Indirect Expense",
        expensesTotal,
      ),
      row("5003", "Purchase Returns", "Direct Expense", -purchaseReturnsTotal),
    ];

    const totalDebit = Number(
      rows.reduce((sum, r) => sum + r.debit, 0).toFixed(2),
    );
    const totalCredit = Number(
      rows.reduce((sum, r) => sum + r.credit, 0).toFixed(2),
    );
    const difference = Number(Math.abs(totalDebit - totalCredit).toFixed(2));
    const isBalanced = difference === 0;

    return {
      asOfDate: filters.endDate || this.localDay(new Date()),
      summary: {
        totalDebit,
        totalCredit,
        difference,
        isBalanced,
      },
      data: rows,
    };
  }

  // ==========================================
  // 15c. CASH FLOW STATEMENT
  // ==========================================
  async getCashFlow(filters: ReportFiltersDto) {
    const dateRange = this.parseDateRange(filters.startDate, filters.endDate);

    const [
      paymentsInAgg,
      paymentsOutAgg,
      expensesAgg,
      incomesAgg,
      bankAccounts,
      transfers,
    ] = await Promise.all([
      this.prisma.payment.aggregate({
        where: {
          deletedAt: null,
          type: "receive",
          ...this.realMoney,
          ...(dateRange && { paymentDate: dateRange }),
        },
        _sum: { amount: true },
        _count: { id: true },
      }),
      this.prisma.payment.aggregate({
        where: {
          deletedAt: null,
          type: "pay",
          ...this.realMoney,
          ...(dateRange && { paymentDate: dateRange }),
        },
        _sum: { amount: true },
        _count: { id: true },
      }),
      this.prisma.expense.aggregate({
        where: {
          deletedAt: null,
          ...(dateRange && { expenseDate: dateRange }),
        },
        _sum: { amount: true },
        _count: { id: true },
      }),
      this.prisma.income.aggregate({
        where: { deletedAt: null, ...(dateRange && { incomeDate: dateRange }) },
        _sum: { amount: true },
        _count: { id: true },
      }),
      this.prisma.bankAccount.findMany({ where: { deletedAt: null } }),
      this.prisma.moneyTransfer.findMany({
        where: {
          deletedAt: null,
          ...(dateRange && { transferDate: dateRange }),
        },
        include: {
          fromAccount: { select: { accountName: true } },
          toAccount: { select: { accountName: true } },
        },
        orderBy: { transferDate: "desc" },
      }),
    ]);

    const customerPayments = this.toNumber(paymentsInAgg._sum.amount);
    const otherIncomes = this.toNumber(incomesAgg._sum.amount);
    const totalInflow = Number((customerPayments + otherIncomes).toFixed(2));

    const supplierPayments = this.toNumber(paymentsOutAgg._sum.amount);
    const expensesTotal = this.toNumber(expensesAgg._sum.amount);
    const totalOutflow = Number((supplierPayments + expensesTotal).toFixed(2));

    const netCashFlow = Number((totalInflow - totalOutflow).toFixed(2));

    const breakdown = [
      {
        category: "OPERATING INFLOW",
        title: "Customer Collections & Sales Inflow",
        amount: customerPayments,
        type: "INFLOW",
      },
      {
        category: "OPERATING INFLOW",
        title: "Miscellaneous & Other Income",
        amount: otherIncomes,
        type: "INFLOW",
      },
      {
        category: "OPERATING OUTFLOW",
        title: "Vendor & Purchase Outflow",
        amount: supplierPayments,
        type: "OUTFLOW",
      },
      {
        category: "OPERATING OUTFLOW",
        title: "Operating Expenses & Overheads",
        amount: expensesTotal,
        type: "OUTFLOW",
      },
    ];

    return {
      asOfDate: filters.endDate || this.localDay(new Date()),
      summary: {
        totalInflow,
        totalOutflow,
        netCashFlow,
        bankAccountsTotal: bankAccounts.reduce(
          (sum, b) => sum + Number(b.currentBalance || 0),
          0,
        ),
      },
      breakdown,
      bankAccounts: bankAccounts.map((b) => ({
        id: b.id,
        name: b.accountName,
        type: b.accountType,
        balance: Number(b.currentBalance),
      })),
      recentTransfers: transfers.map((t) => ({
        id: t.id,
        date: t.transferDate,
        fromAccount: t.fromAccount.accountName,
        toAccount: t.toAccount.accountName,
        amount: Number(t.amount),
        reference: t.reference,
      })),
    };
  }

  // ==========================================
  // 16. INVOICE REPORT
  // ==========================================
  async getInvoiceReport(filters: ReportFiltersDto) {
    const { page, limit, skip } = this.getPagination(
      filters.page,
      filters.limit,
    );
    const dateRange = this.parseDateRange(filters.startDate, filters.endDate);

    const where: any = {
      deletedAt: null,
      ...(dateRange && { saleDate: dateRange }),
      ...(filters.branchId && { branchId: filters.branchId }),
      ...(filters.warehouseId && { warehouseId: filters.warehouseId }),
      ...(filters.customerId && { customerId: filters.customerId }),
      status: this.billStatus(filters),
      ...(filters.search && {
        OR: [
          { invoiceNumber: { contains: filters.search } },
          { customer: { name: { contains: filters.search } } },
        ],
      }),
    };

    const [returned, paidCount, aggregate, totalRecords, sales] =
      await Promise.all([
        // All returns of the listed bills, so that total - returned - paid = due
        this.prisma.saleReturn.aggregate({
          where: { deletedAt: null, sale: where },
          _sum: { totalAmount: true },
        }),
        this.prisma.sale.count({ where: { ...where, paymentStatus: "Paid" } }),
        this.prisma.sale.aggregate({
          where,
          _count: { id: true },
          _sum: {
            subTotal: true,
            taxTotal: true,
            discountTotal: true,
            grandTotal: true,
            paid: true,
            due: true,
          },
        }),
        this.prisma.sale.count({ where }),
        this.prisma.sale.findMany({
          where,
          skip,
          take: limit,
          orderBy: { saleDate: filters.sortOrder === "asc" ? "asc" : "desc" },
          include: {
            customer: {
              select: { id: true, name: true, phone: true, email: true },
            },
            branch: { select: { id: true, name: true } },
            returns: {
              where: { deletedAt: null },
              select: { totalAmount: true },
            },
            payments: {
              where: { deletedAt: null, payment: this.realMoney },
              include: {
                payment: {
                  select: {
                    id: true,
                    amount: true,
                    paymentMethod: true,
                    paymentDate: true,
                  },
                },
              },
            },
          },
        }),
      ]);

    const formattedData = sales.map((sale) => {
      const method = sale.payments?.[0]?.payment?.paymentMethod || "-";
      const grandTotal = this.toNumber(sale.grandTotal);
      const paid = this.toNumber(sale.paid);
      const due = this.toNumber(sale.due);
      const paymentStatus = sale.paymentStatus || "Unpaid";

      return {
        id: sale.id,
        invoiceNumber: sale.invoiceNumber,
        date: sale.saleDate
          ? `${this.localDay(sale.saleDate)} ${new Date(sale.saleDate).toTimeString().slice(0, 5)}`
          : "",
        customerName: sale.customer?.name || "Walk-in Customer",
        customerPhone: sale.customer?.phone || "",
        customerId: sale.customer?.id,
        branchName: sale.branch?.name || "",
        taxableAmount: this.toNumber(sale.subTotal),
        taxAmount: this.toNumber(sale.taxTotal),
        discount: this.toNumber(sale.discountTotal),
        grandTotal,
        returnedAmount: this.sumReturns(sale.returns),
        paidAmount: paid,
        dueAmount: due,
        paymentMethod: method,
        paymentStatus,
        status: sale.status,
      };
    });

    return {
      summary: {
        totalInvoices: aggregate._count.id,
        paidCount,
        totalTaxable: this.toNumber(aggregate._sum.subTotal),
        totalTax: this.toNumber(aggregate._sum.taxTotal),
        totalDiscount: this.toNumber(aggregate._sum.discountTotal),
        totalGrandTotal: this.toNumber(aggregate._sum.grandTotal),
        totalReturned: this.toNumber(returned._sum.totalAmount),
        totalPaid: this.toNumber(aggregate._sum.paid),
        totalDue: this.toNumber(aggregate._sum.due),
      },
      pagination: {
        page,
        limit,
        totalPages: Math.ceil(totalRecords / limit),
        totalRecords,
      },
      data: formattedData,
    };
  }

  // ==========================================
  // 17. PRODUCT REPORT
  // ==========================================
  async getProductReport(filters: ReportFiltersDto) {
    const { page, limit, skip } = this.getPagination(
      filters.page,
      filters.limit,
    );
    const dateRange = this.parseDateRange(filters.startDate, filters.endDate);

    const billWhere: any = {
      deletedAt: null,
      status: { in: POSTED_STATUS_VALUES },
      ...(filters.branchId && { branchId: filters.branchId }),
      ...(filters.warehouseId && { warehouseId: filters.warehouseId }),
    };

    const productWhere: any = {
      deletedAt: null,
      ...(filters.categoryId && { categoryId: filters.categoryId }),
      ...(filters.brandId && { brandId: filters.brandId }),
      ...(filters.productId && { id: filters.productId }),
      ...(filters.search && {
        OR: [
          { name: { contains: filters.search } },
          { sku: { contains: filters.search } },
          { productCode: { contains: filters.search } },
        ],
      }),
    };

    const soldLine = {
      productUnit: true,
      product: {
        select: { averageCost: true, purchasePrice: true, prices: true },
      },
    };
    const [totalProducts, products, soldItems, returns] = await Promise.all([
      this.prisma.product.count({ where: productWhere }),
      this.prisma.product.findMany({
        where: productWhere,
        skip,
        take: limit,
        orderBy: { name: "asc" },
        include: {
          category: { select: { name: true } },
          brand: { select: { name: true } },
          baseUnit: { select: { shortName: true, name: true } },
          prices: true,
          stockBalances: {
            where: {
              ...(filters.warehouseId && { warehouseId: filters.warehouseId }),
            },
          },
        },
      }),
      this.prisma.saleItem.findMany({
        where: {
          deletedAt: null,
          sale: { ...billWhere, ...(dateRange && { saleDate: dateRange }) },
          product: productWhere,
        },
        include: soldLine,
      }),
      this.prisma.saleReturnItem.findMany({
        where: {
          deletedAt: null,
          product: productWhere,
          saleReturn: {
            deletedAt: null,
            sale: billWhere,
            ...(dateRange && { returnDate: dateRange }),
          },
        },
        include: {
          saleReturn: {
            select: {
              sale: {
                select: {
                  items: { where: { deletedAt: null }, include: soldLine },
                },
              },
            },
          },
        },
      }),
    ]);

    const unitCostOf = (product: any): number =>
      this.toNumber(
        product.averageCost ||
          product.purchasePrice ||
          product.prices?.find((p: any) => p.priceType === "PURCHASE")?.price ||
          0,
      );

    // Same rule as the profit report: without tax, less returns on the day of the return, cost as
    // stored at the time of sale. Today's cost only for older lines without a stored one
    const lineCost = (item: any): number =>
      item.costAmount !== null && item.costAmount !== undefined
        ? Number(item.costAmount)
        : lineBaseQuantity(item) * unitCostOf(item.product);
    const totals = new Map<
      string,
      { units: number; revenue: number; cost: number }
    >();
    const add = (id: bigint, units: number, revenue: number, cost: number) => {
      const e = totals.get(id.toString()) || { units: 0, revenue: 0, cost: 0 };
      e.units += units;
      e.revenue += revenue;
      e.cost += cost;
      totals.set(id.toString(), e);
    };
    for (const item of soldItems) {
      add(
        item.productId,
        lineBaseQuantity(item),
        this.toNumber(item.total) - this.toNumber(item.taxAmount),
        lineCost(item),
      );
    }
    for (const item of returns) {
      add(
        item.productId,
        -lineBaseQuantity(item),
        -(this.toNumber(item.total) - this.toNumber(item.taxAmount)),
        -this.returnedCost(item, item.saleReturn.sale.items, lineCost),
      );
    }

    // Over all products that match, not only the page on screen
    let overallUnitsSold = 0;
    let overallRevenue = 0;
    let overallCost = 0;
    for (const e of totals.values()) {
      overallUnitsSold += e.units;
      overallRevenue += e.revenue;
      overallCost += e.cost;
    }
    const overallProfit = overallRevenue - overallCost;

    const formattedData = products.map((product) => {
      const unitCost = unitCostOf(product);
      const sellingPrice =
        product.prices?.find(
          (p) => p.priceType === "SELLING" || p.priceType === "RETAIL",
        )?.price ||
        product.retailPrice ||
        0;

      const sold = totals.get(product.id.toString());
      const unitsSold = sold?.units ?? 0;
      const revenue = sold?.revenue ?? 0;
      const cost = Number((sold?.cost ?? 0).toFixed(2));
      const profit = Number((revenue - cost).toFixed(2));
      const margin =
        revenue > 0 ? Number(((profit / revenue) * 100).toFixed(1)) : 0;

      const currentStock = product.stockBalances.reduce(
        (sum, b) => sum + this.toNumber(b.quantity, 4),
        0,
      );

      return {
        id: product.id,
        sku: product.sku || product.productCode || `SKU-${product.id}`,
        name: product.name,
        category: product.category?.name || "General",
        brand: product.brand?.name || "",
        unit: product.baseUnit?.shortName || product.baseUnit?.name || "Units",
        unitsSold: Number(unitsSold.toFixed(2)),
        revenue: Number(revenue.toFixed(2)),
        cost,
        profit,
        margin,
        sellingPrice: this.toNumber(sellingPrice),
        unitCost,
        currentStock: Number(currentStock.toFixed(2)),
      };
    });

    return {
      summary: {
        totalProducts,
        totalUnitsSold: Number(overallUnitsSold.toFixed(2)),
        totalRevenue: Number(overallRevenue.toFixed(2)),
        totalCost: Number(overallCost.toFixed(2)),
        totalProfit: Number(overallProfit.toFixed(2)),
        averageMargin:
          overallRevenue > 0
            ? Number(((overallProfit / overallRevenue) * 100).toFixed(1))
            : 0,
      },
      pagination: {
        page,
        limit,
        totalPages: Math.ceil(totalProducts / limit),
        totalRecords: totalProducts,
      },
      data: formattedData,
    };
  }

  // ==========================================
  // 18. ANNUAL REPORT
  // ==========================================
  async getAnnualReport(filters: ReportFiltersDto) {
    // Financial year, named by the calendar year it starts in: 2026 is April 2026 to March 2027
    const targetYear = filters.year || financialYearOf(new Date());
    const { gte: startOfYear, lte: endOfYear } = financialYearRange(targetYear);
    const monthIndex = (date: Date) => (new Date(date).getMonth() + 9) % 12;

    const inYear = { gte: startOfYear, lte: endOfYear };
    const billWhere: any = {
      deletedAt: null,
      status: { in: POSTED_STATUS_VALUES },
      ...(filters.branchId && { branchId: filters.branchId }),
    };
    // On the day of the return, as in the net profit
    const returnedInYear = { deletedAt: null, returnDate: inYear };
    const [
      sales,
      saleReturns,
      profits,
      lastYear,
      purchases,
      purchaseReturns,
      expenses,
      incomes,
    ] = await Promise.all([
      this.prisma.sale.findMany({
        where: { ...billWhere, saleDate: inYear },
        select: { saleDate: true, grandTotal: true },
      }),
      this.prisma.saleReturn.findMany({
        where: { ...returnedInYear, sale: billWhere },
        select: { returnDate: true, totalAmount: true },
      }),
      this.profitRows(billWhere, inYear),
      this.prisma.sale.aggregate({
        where: {
          ...billWhere,
          saleDate: {
            gte: financialYearRange(targetYear - 1).gte,
            lt: startOfYear,
          },
        },
        _sum: { grandTotal: true },
      }),
      this.prisma.purchase.findMany({
        where: {
          deletedAt: null,
          status: { in: POSTED_STATUS_VALUES },
          purchaseDate: inYear,
          ...(filters.branchId && { branchId: filters.branchId }),
        },
        select: { purchaseDate: true, grandTotal: true },
      }),
      this.prisma.purchaseReturn.findMany({
        where: { ...returnedInYear, purchase: billWhere },
        select: { returnDate: true, totalAmount: true },
      }),
      this.prisma.expense.findMany({
        where: {
          deletedAt: null,
          expenseDate: { gte: startOfYear, lte: endOfYear },
          ...(filters.branchId && { branchId: filters.branchId }),
        },
        select: {
          expenseDate: true,
          amount: true,
        },
      }),
      this.prisma.income.findMany({
        where: {
          deletedAt: null,
          incomeDate: { gte: startOfYear, lte: endOfYear },
          ...(filters.branchId && { branchId: filters.branchId }),
        },
        select: { incomeDate: true, amount: true },
      }),
    ]);

    const monthNames = [
      "Apr",
      "May",
      "Jun",
      "Jul",
      "Aug",
      "Sep",
      "Oct",
      "Nov",
      "Dec",
      "Jan",
      "Feb",
      "Mar",
    ];

    const monthsData = monthNames.map((mName, idx) => {
      return {
        monthIndex: idx,
        month: `${mName} ${idx < 9 ? targetYear : targetYear + 1}`,
        sales: 0,
        salesReturned: 0,
        purchases: 0,
        purchasesReturned: 0,
        expenses: 0,
        otherIncome: 0,
        grossProfit: 0,
        orders: 0,
      };
    });

    sales.forEach((s) => {
      const mIdx = monthIndex(s.saleDate);
      if (monthsData[mIdx]) {
        monthsData[mIdx].sales += this.toNumber(s.grandTotal);
        monthsData[mIdx].orders++;
      }
    });

    saleReturns.forEach((r) => {
      monthsData[monthIndex(r.returnDate)].salesReturned += this.toNumber(
        r.totalAmount,
      );
    });

    profits.rows.forEach((r) => {
      monthsData[monthIndex(r.date)].grossProfit += r.grossProfit;
    });

    purchases.forEach((p) => {
      const mIdx = monthIndex(p.purchaseDate);
      if (monthsData[mIdx]) {
        monthsData[mIdx].purchases += this.toNumber(p.grandTotal);
      }
    });

    purchaseReturns.forEach((r) => {
      monthsData[monthIndex(r.returnDate)].purchasesReturned += this.toNumber(
        r.totalAmount,
      );
    });

    expenses.forEach((e) => {
      const mIdx = monthIndex(e.expenseDate);
      if (monthsData[mIdx]) {
        monthsData[mIdx].expenses += this.toNumber(e.amount);
      }
    });

    incomes.forEach((i) => {
      monthsData[monthIndex(i.incomeDate)].otherIncome += this.toNumber(
        i.amount,
      );
    });

    const months = monthsData.map((m) => {
      const salesVal = Number(m.sales.toFixed(2));
      const purVal = Number(m.purchases.toFixed(2));
      const expVal = Number(m.expenses.toFixed(2));
      const grossProfit = Number(m.grossProfit.toFixed(2));
      const otherIncome = Number(m.otherIncome.toFixed(2));
      const netProfit = Number((grossProfit + otherIncome - expVal).toFixed(2));
      const salesReturned = Number(m.salesReturned.toFixed(2));
      // The net profit is without returns, so the sales it is measured on are too
      const netSales = salesVal - salesReturned;
      const margin =
        netSales > 0 ? Number(((netProfit / netSales) * 100).toFixed(1)) : 0;

      return {
        month: m.month,
        sales: salesVal,
        salesReturned,
        purchases: purVal,
        purchasesReturned: Number(m.purchasesReturned.toFixed(2)),
        expenses: expVal,
        otherIncome,
        grossProfit,
        netProfit,
        margin,
        orders: m.orders,
      };
    });

    const totalTurnover = Number(
      months.reduce((sum, m) => sum + m.sales, 0).toFixed(2),
    );
    const previousTurnover = this.toNumber(lastYear._sum.grandTotal);
    const totalPurchases = Number(
      months.reduce((sum, m) => sum + m.purchases, 0).toFixed(2),
    );
    const totalExpenses = Number(
      months.reduce((sum, m) => sum + m.expenses, 0).toFixed(2),
    );
    const totalNetProfit = Number(
      months.reduce((sum, m) => sum + m.netProfit, 0).toFixed(2),
    );
    const totalOrders = months.reduce((sum, m) => sum + m.orders, 0);
    const totalSalesReturned = Number(
      months.reduce((sum, m) => sum + m.salesReturned, 0).toFixed(2),
    );
    const totalNetSales = totalTurnover - totalSalesReturned;
    const avgNetMargin =
      totalNetSales > 0
        ? Number(((totalNetProfit / totalNetSales) * 100).toFixed(1))
        : 0;

    return {
      summary: {
        year: targetYear,
        yearLabel: financialYearLabel(targetYear),
        totalTurnover,
        totalSalesReturned,
        totalPurchases,
        totalPurchasesReturned: Number(
          months.reduce((sum, m) => sum + m.purchasesReturned, 0).toFixed(2),
        ),
        totalExpenses,
        totalNetProfit,
        totalOrders,
        avgNetMargin,
        growthRate:
          previousTurnover > 0
            ? Number(
                (
                  ((totalTurnover - previousTurnover) / previousTurnover) *
                  100
                ).toFixed(1),
              )
            : 0,
      },
      months,
    };
  }
}
