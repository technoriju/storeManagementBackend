import { Injectable, Logger } from "@nestjs/common";
import { PrismaService } from "../../infrastructure/data-access/prisma/prisma.service";
import {
  POSTED_STATUS_VALUES,
  stockUnitCost,
} from "../inventory/stock-ledger.helper";
import { ReportsService } from "../reports/reports.service";
import {
  DashboardMetricsDto,
  ChartPointDto,
  RecentSaleItemDto,
} from "./dto/dashboard-metrics.dto";

interface CachedMetrics {
  timestamp: number;
  data: DashboardMetricsDto;
}

@Injectable()
export class DashboardService {
  private readonly logger = new Logger(DashboardService.name);
  private cache: Map<string, CachedMetrics> = new Map();
  private readonly CACHE_TTL_MS = 5000; // 5-second cache for instant sub-5ms repeated loads

  constructor(
    private readonly prisma: PrismaService,
    private readonly reports: ReportsService,
  ) {}

  async getMetrics(
    branchId?: number,
    dateStr?: string,
  ): Promise<DashboardMetricsDto> {
    const cacheKey = `dashboard_${branchId || "all"}_${dateStr || "today"}`;
    const cached = this.cache.get(cacheKey);
    const nowMs = Date.now();

    if (cached && nowMs - cached.timestamp < this.CACHE_TTL_MS) {
      return cached.data;
    }

    let targetDate = new Date();
    let yr = targetDate.getFullYear();
    let mo = targetDate.getMonth();
    let da = targetDate.getDate();

    if (dateStr && /^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
      const [y, m, d] = dateStr.split("-").map(Number);
      yr = y;
      mo = m - 1;
      da = d;
      targetDate = new Date(yr, mo, da, 12, 0, 0);
    }

    // Local calendar day (toISOString would give yesterday east of UTC)
    const dayOf = (d: Date | string) => {
      const x = new Date(d);
      return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}-${String(x.getDate()).padStart(2, "0")}`;
    };
    const dayKey = dayOf(targetDate);

    // Local day window
    const localStart = new Date(yr, mo, da, 0, 0, 0, 0);
    const localEnd = new Date(yr, mo, da, 23, 59, 59, 999);

    // UTC day window
    const utcStart = new Date(Date.UTC(yr, mo, da, 0, 0, 0, 0));
    const utcEnd = new Date(Date.UTC(yr, mo, da, 23, 59, 59, 999));

    // Wide window covering both local and UTC boundaries
    const todayStart = new Date(
      Math.min(localStart.getTime(), utcStart.getTime()),
    );
    const todayEnd = new Date(Math.max(localEnd.getTime(), utcEnd.getTime()));

    // 7 days ago from target date
    const sevenDaysAgo = new Date(todayStart);
    sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 6);

    // 12 months (from the start of the first one) up to the target date
    const yearStart = new Date(
      targetDate.getFullYear(),
      targetDate.getMonth() - 11,
      1,
      0,
      0,
      0,
      0,
    );

    const branchFilter = branchId ? { branchId } : {};

    try {
      const [
        todaySalesAgg,
        todayPurchasesAgg,
        todayExpensesAgg,
        todayProfit,
        totalSalesAgg,
        totalPurchasesAgg,
        totalSalesReturnAgg,
        totalPurchaseReturnAgg,
        totalCustomers,
        totalSuppliers,
        totalProducts,
        customersOutstandingAgg,
        walkInDueAgg,
        recentSalesRaw,
        weeklySalesRaw,
        weeklyPurchasesRaw,
        monthlySalesRaw,
        monthlyPurchasesRaw,
        stockBalances,
        lowStockCount,
        customerSalesGroups,
      ] = await Promise.all([
        // 1. Today's sales (by bill date, like the sales report)
        this.prisma.sale
          .aggregate({
            where: {
              ...branchFilter,
              saleDate: { gte: todayStart, lte: todayEnd },
              status: { in: POSTED_STATUS_VALUES },
              deletedAt: null,
            },
            _sum: { grandTotal: true },
            _count: { id: true },
          })
          .catch((e) => {
            this.logger.warn(`Failed today sales aggregate: ${e.message}`);
            return { _sum: { grandTotal: 0 }, _count: { id: 0 } };
          }),

        // 2. Today's purchases (by bill date)
        this.prisma.purchase
          .aggregate({
            where: {
              ...branchFilter,
              purchaseDate: { gte: todayStart, lte: todayEnd },
              status: { in: POSTED_STATUS_VALUES },
              deletedAt: null,
            },
            _sum: { grandTotal: true },
          })
          .catch((e) => {
            this.logger.warn(`Failed today purchases aggregate: ${e.message}`);
            return { _sum: { grandTotal: 0 } };
          }),

        // 3. Today's expenses (by expense date)
        this.prisma.expense
          .aggregate({
            where: {
              ...branchFilter,
              expenseDate: { gte: todayStart, lte: todayEnd },
              deletedAt: null,
            },
            _sum: { amount: true },
          })
          .catch((e) => {
            this.logger.warn(`Failed today expenses aggregate: ${e.message}`);
            return { _sum: { amount: 0 } };
          }),

        // 4. Today's cost and profit, from the profit report so both always agree
        this.reports
          .getProfitReport({
            startDate: dayKey,
            endDate: dayKey,
            branchId: branchId as any,
            limit: 1,
          })
          .then((r) => r.summary)
          .catch((e) => {
            this.logger.warn(`Failed today profit: ${e.message}`);
            return null;
          }),

        // 5. Total all-time sales
        this.prisma.sale
          .aggregate({
            where: {
              ...branchFilter,
              status: { in: POSTED_STATUS_VALUES },
              deletedAt: null,
            },
            _sum: { grandTotal: true },
          })
          .catch(() => ({ _sum: { grandTotal: 0 } })),

        // 6. Total all-time purchases
        this.prisma.purchase
          .aggregate({
            where: {
              ...branchFilter,
              status: { in: POSTED_STATUS_VALUES },
              deletedAt: null,
            },
            _sum: { grandTotal: true },
          })
          .catch(() => ({ _sum: { grandTotal: 0 } })),

        // 7. Total sales return
        this.prisma.saleReturn
          .aggregate({
            where: { deletedAt: null, sale: { deletedAt: null } },
            _sum: { totalAmount: true },
          })
          .catch(() => ({ _sum: { totalAmount: 0 } })),

        // 8. Total purchase return
        this.prisma.purchaseReturn
          .aggregate({
            where: { deletedAt: null, purchase: { deletedAt: null } },
            _sum: { totalAmount: true },
          })
          .catch(() => ({ _sum: { totalAmount: 0 } })),

        // 9. Total customers count
        this.prisma.customer
          .count({
            where: { deletedAt: null },
          })
          .catch(() => 0),

        // 10. Total suppliers count
        this.prisma.supplier
          .count({
            where: { deletedAt: null },
          })
          .catch(() => 0),

        // 11. Total products count
        this.prisma.product
          .count({
            where: { deletedAt: null },
          })
          .catch(() => 0),

        // 12. Outstanding balance
        this.prisma.customer
          .aggregate({
            // Dues only: one customer's advance does not lower what the others owe
            where: { deletedAt: null, outstandingBalance: { gt: 0 } },
            _sum: { outstandingBalance: true },
          })
          .catch(() => ({ _sum: { outstandingBalance: 0 } })),

        // 12b. Unpaid bills without a customer are in nobody's balance
        this.prisma.sale
          .aggregate({
            where: {
              customerId: null,
              status: { in: POSTED_STATUS_VALUES },
              deletedAt: null,
            },
            _sum: { due: true },
          })
          .catch(() => ({ _sum: { due: 0 } })),

        // 13. Recent 5 sales
        this.prisma.sale
          .findMany({
            where: {
              ...branchFilter,
              status: { not: "CANCELLED" },
              deletedAt: null,
            },
            take: 5,
            orderBy: { id: "desc" },
            select: {
              id: true,
              invoiceNumber: true,
              grandTotal: true,
              paymentStatus: true,
              saleDate: true,
              createdAt: true,
              customer: { select: { name: true } },
            },
          })
          .catch(() => []),

        // 14. Weekly sales points
        this.prisma.sale
          .findMany({
            where: {
              ...branchFilter,
              saleDate: { gte: sevenDaysAgo },
              status: { in: POSTED_STATUS_VALUES },
              deletedAt: null,
            },
            select: { saleDate: true, grandTotal: true },
          })
          .catch(() => []),

        // 15. Weekly purchase points
        this.prisma.purchase
          .findMany({
            where: {
              ...branchFilter,
              purchaseDate: { gte: sevenDaysAgo },
              status: { in: POSTED_STATUS_VALUES },
              deletedAt: null,
            },
            select: { purchaseDate: true, createdAt: true, grandTotal: true },
          })
          .catch(() => []),

        // 16. Monthly sales points
        this.prisma.sale
          .findMany({
            where: {
              ...branchFilter,
              saleDate: { gte: yearStart },
              status: { in: POSTED_STATUS_VALUES },
              deletedAt: null,
            },
            select: { saleDate: true, grandTotal: true },
          })
          .catch(() => []),

        // 17. Monthly purchase points
        this.prisma.purchase
          .findMany({
            where: {
              ...branchFilter,
              purchaseDate: { gte: yearStart },
              status: { in: POSTED_STATUS_VALUES },
              deletedAt: null,
            },
            select: { purchaseDate: true, grandTotal: true },
          })
          .catch(() => []),

        // 18. Stock balances for current stock value
        this.prisma.stockBalance
          .findMany({
            where: { product: { deletedAt: null, isActive: true } },
            select: {
              quantity: true,
              product: { select: { averageCost: true, purchasePrice: true } },
            },
          })
          .catch(() => []),

        // 19. Low stock product count (stock of all warehouses together)
        this.prisma.stockBalance
          .groupBy({
            by: ["productId"],
            where: { product: { deletedAt: null } },
            _sum: { quantity: true },
            having: { quantity: { _sum: { lte: 5 } } },
          })
          .then((rows) => rows.length)
          .catch(() => 0),

        // 20. Customer repeat purchase distribution
        this.prisma.sale
          .groupBy({
            by: ["customerId"],
            where: {
              ...branchFilter,
              customerId: { not: null },
              status: { in: POSTED_STATUS_VALUES },
              deletedAt: null,
            },
            _count: { id: true },
          })
          .catch(() => []),
      ]);

      const todaySales = Number(todaySalesAgg._sum?.grandTotal || 0);
      const todayOrdersCount = Number(todaySalesAgg._count?.id || 0);
      const todayPurchases = Number(todayPurchasesAgg._sum?.grandTotal || 0);
      const expenses = Number(todayExpensesAgg._sum?.amount || 0);

      // Revenue without tax and net of returns, less cost of goods
      const todayCogs = todayProfit?.costOfGoodsSold || 0;
      const profit = todayProfit?.grossProfit || 0;
      const netProfit = Math.round((profit - expenses) * 100) / 100;
      const profitMargin =
        Math.round((todayProfit?.grossProfitMargin || 0) * 10) / 10;

      // Calculate Stock Value
      let currentStockValue = 0;
      for (const sb of stockBalances) {
        const qty = Number(sb.quantity || 0);
        const cost = stockUnitCost(sb.product) ?? 0;
        currentStockValue += qty * cost;
      }

      // Customer repeat distribution
      let firstTime = 0;
      let returnCount = 0;
      for (const group of customerSalesGroups) {
        if (group._count.id > 1) {
          returnCount++;
        } else {
          firstTime++;
        }
      }
      if (firstTime === 0 && returnCount === 0 && totalCustomers > 0) {
        firstTime = totalCustomers;
      }

      // Recent Sales Formatting
      const recentSales: RecentSaleItemDto[] = recentSalesRaw.map((s) => ({
        id: Number(s.id),
        invoiceNumber: s.invoiceNumber || `INV-${s.id}`,
        customerName: s.customer?.name || "Walk-in Customer",
        total: Number(s.grandTotal || 0),
        paymentStatus: s.paymentStatus || "Paid",
        date: dayOf(s.saleDate || s.createdAt),
      }));

      // Hourly Data for Today (8 am, 10 am, 12 pm, 2 pm, 4 pm, 6 pm, 8 pm)
      const hourlySalesData: ChartPointDto[] = [
        { label: "8 am", sales: 0, purchase: 0 },
        { label: "10 am", sales: 0, purchase: 0 },
        { label: "12 pm", sales: 0, purchase: 0 },
        { label: "2 pm", sales: 0, purchase: 0 },
        { label: "4 pm", sales: 0, purchase: 0 },
        { label: "6 pm", sales: 0, purchase: 0 },
        { label: "8 pm", sales: 0, purchase: 0 },
      ];
      const hourSlot = (d: Date | string) =>
        hourlySalesData[
          Math.min(6, Math.max(0, Math.floor((new Date(d).getHours() - 7) / 2)))
        ];
      for (const s of weeklySalesRaw) {
        if (dayOf(s.saleDate) === dayKey)
          hourSlot(s.saleDate).sales += Number(s.grandTotal || 0);
      }
      // A purchase date has no time of day, so the time it was entered is used
      for (const p of weeklyPurchasesRaw) {
        if (dayOf(p.purchaseDate) === dayKey)
          hourSlot(p.createdAt).purchase += Number(p.grandTotal || 0);
      }

      // Weekly Data (last 7 days)
      const dayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
      const weeklyMap = new Map<string, { sales: number; purchase: number }>();
      for (let i = 6; i >= 0; i--) {
        const key = dayOf(new Date(yr, mo, da - i));
        weeklyMap.set(key, { sales: 0, purchase: 0 });
      }

      for (const s of weeklySalesRaw) {
        const key = dayOf(s.saleDate);
        const entry = weeklyMap.get(key);
        if (entry) {
          entry.sales += Number(s.grandTotal || 0);
        }
      }

      for (const p of weeklyPurchasesRaw) {
        const key = dayOf(p.purchaseDate);
        const entry = weeklyMap.get(key);
        if (entry) {
          entry.purchase += Number(p.grandTotal || 0);
        }
      }

      const weeklySalesData: ChartPointDto[] = Array.from(
        weeklyMap.entries(),
      ).map(([key, val]) => {
        return {
          label: dayNames[new Date(`${key}T12:00:00`).getDay()],
          sales: Math.round(val.sales),
          purchase: Math.round(val.purchase),
        };
      });

      const monthNames = [
        "Jan",
        "Feb",
        "Mar",
        "Apr",
        "May",
        "Jun",
        "Jul",
        "Aug",
        "Sep",
        "Oct",
        "Nov",
        "Dec",
      ];
      // Daily data (last 30 days)
      const dailyMap = new Map<
        string,
        { label: string; sales: number; purchase: number }
      >();
      for (let i = 29; i >= 0; i--) {
        const d = new Date(yr, mo, da - i);
        dailyMap.set(dayOf(d), {
          label: `${d.getDate()} ${monthNames[d.getMonth()]}`,
          sales: 0,
          purchase: 0,
        });
      }
      for (const s of monthlySalesRaw) {
        const entry = dailyMap.get(dayOf(s.saleDate));
        if (entry) entry.sales += Number(s.grandTotal || 0);
      }
      for (const p of monthlyPurchasesRaw) {
        const entry = dailyMap.get(dayOf(p.purchaseDate));
        if (entry) entry.purchase += Number(p.grandTotal || 0);
      }

      // Monthly data (last 12 months)
      const monthlyMap = new Map<
        string,
        { label: string; sales: number; purchase: number }
      >();
      for (let i = 11; i >= 0; i--) {
        const d = new Date(
          targetDate.getFullYear(),
          targetDate.getMonth() - i,
          1,
        );
        const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
        monthlyMap.set(key, {
          label: monthNames[d.getMonth()],
          sales: 0,
          purchase: 0,
        });
      }

      for (const s of monthlySalesRaw) {
        const d = new Date(s.saleDate);
        const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
        const entry = monthlyMap.get(key);
        if (entry) {
          entry.sales += Number(s.grandTotal || 0);
        }
      }

      for (const p of monthlyPurchasesRaw) {
        const d = new Date(p.purchaseDate);
        const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
        const entry = monthlyMap.get(key);
        if (entry) {
          entry.purchase += Number(p.grandTotal || 0);
        }
      }

      const points = (
        map: Map<string, { label: string; sales: number; purchase: number }>,
      ): ChartPointDto[] =>
        Array.from(map.values()).map((m) => ({
          label: m.label,
          sales: Math.round(m.sales),
          purchase: Math.round(m.purchase),
        }));
      const dailySalesData = points(dailyMap);
      const yearlySalesData = points(monthlyMap);

      const metrics: DashboardMetricsDto = {
        selectedDate: dayKey,
        todaySales: Math.round(todaySales * 100) / 100,
        todayPurchases: Math.round(todayPurchases * 100) / 100,
        todayCogs,
        currentStockValue: Math.round(currentStockValue * 100) / 100,
        outstanding:
          Math.round(
            (Number(customersOutstandingAgg._sum?.outstandingBalance || 0) +
              Number(walkInDueAgg._sum?.due || 0)) *
              100,
          ) / 100,
        profit,
        netProfit,
        profitMargin,
        expenses: Math.round(expenses * 100) / 100,
        todayOrdersCount,
        totalSales:
          Math.round(Number(totalSalesAgg._sum?.grandTotal || 0) * 100) / 100,
        totalPurchases:
          Math.round(Number(totalPurchasesAgg._sum?.grandTotal || 0) * 100) /
          100,
        totalSalesReturn:
          Math.round(Number(totalSalesReturnAgg._sum?.totalAmount || 0) * 100) /
          100,
        totalPurchaseReturn:
          Math.round(
            Number(totalPurchaseReturnAgg._sum?.totalAmount || 0) * 100,
          ) / 100,
        totalCustomers,
        totalSuppliers,
        totalProducts,
        lowStockCount,
        recentSales,
        hourlySalesData,
        weeklySalesData,
        monthlySalesData: yearlySalesData.slice(-6),
        dailySalesData,
        yearlySalesData,
        customerDistribution: {
          firstTime,
          returnCount,
        },
      };

      this.cache.set(cacheKey, { timestamp: Date.now(), data: metrics });
      return metrics;
    } catch (error) {
      this.logger.error(
        `Failed to build dashboard metrics: ${error.message}`,
        error.stack,
      );
      throw error;
    }
  }

  clearCache(branchId?: number) {
    if (branchId) {
      const prefix = `dashboard_${branchId}_`;
      for (const k of this.cache.keys()) {
        if (k.startsWith(prefix) || k === `dashboard_${branchId}`) {
          this.cache.delete(k);
        }
      }
    } else {
      this.cache.clear();
    }
  }
}
