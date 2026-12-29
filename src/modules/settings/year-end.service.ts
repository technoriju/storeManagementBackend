import { ConflictException, Injectable, Logger } from "@nestjs/common";
import { once } from "events";
import type { Response } from "express";
import { createGzip } from "zlib";
import { finished } from "stream/promises";
import {
  closedYear,
  financialYearLabel,
  financialYearOf,
  financialYearRange,
} from "../../common/financial-year";
import { requestContext } from "../../common/request-context";
import { PrismaService } from "../../infrastructure/data-access/prisma/prisma.service";
import { IntegrityService } from "../audit/integrity.service";
import { POSTED_STATUS_VALUES } from "../inventory/stock-ledger.helper";
import { ReportsService } from "../reports/reports.service";
import { writeBackup } from "./database-backup";
import { YearLockDto } from "./dto/year-lock.dto";
import { SettingsService } from "./settings.service";

export interface Figure {
  group: string;
  item: string;
  amount: number;
}

export interface Check {
  key: string;
  ok: boolean;
  /** The year cannot be closed while this is not ok; the others are only shown */
  required: boolean;
  text: string;
}

const HOURS = 60 * 60 * 1000;
const BACKUP_ACTION = "backup";

/** Up to three names of a longer list */
const names = (list: string[]) =>
  list.slice(0, 3).join(", ") +
  (list.length > 3 ? ` and ${list.length - 3} more` : "");

/** What the owner looks at before closing a financial year, and what is kept when it is closed. */
@Injectable()
export class YearEndService {
  private readonly logger = new Logger(YearEndService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly reports: ReportsService,
    private readonly integrity: IntegrityService,
  ) {}

  async overview(year: number) {
    const closed = await closedYear(this.prisma);
    const isClosed = closed !== null && year <= closed;
    // One after the other: each reads the entries of a whole year
    const checks = isClosed ? [] : await this.checks(year);
    const figures = await this.figures(year);
    const saved = await this.prisma.yearClosing.findFirst({
      where: { year },
      orderBy: { id: "desc" },
    });
    return {
      year,
      label: financialYearLabel(year),
      closed: isClosed,
      checks,
      figures,
      // Figures of the moment of closing; after the year was opened again they are out of date
      closing:
        isClosed && saved
          ? {
              closedAt: saved.createdAt,
              figures: JSON.parse(saved.figures) as Figure[],
            }
          : null,
    };
  }

  /** Closes or opens years. Closing needs the required checks and keeps the figures of the year. */
  async setYearLock(dto: YearLockDto, userId?: number) {
    const before = await closedYear(this.prisma);
    const next = dto.closedYear ?? null;
    if (next === null || (before !== null && next <= before))
      return this.settings.setYearLock(dto, userId);

    const open =
      financialYearRange(next).lte < new Date()
        ? (await this.checks(next)).filter((c) => c.required && !c.ok)
        : [];
    if (open.length)
      throw new ConflictException(
        `The financial year ${financialYearLabel(next)} cannot be closed yet. ${open.map((c) => c.text).join(" ")}`,
      );
    // Lock first: a bill that arrives now must not change the figures after they were read
    const lock = await this.settings.setYearLock(dto, userId);
    try {
      await this.prisma.yearClosing.create({
        data: {
          year: next,
          figures: JSON.stringify(await this.figures(next)),
          userId: userId ?? null,
        },
      });
    } catch (error) {
      await this.settings.setYearLock(
        { closedYear: before, reason: "The closing figures were not saved" },
        userId,
      );
      throw error;
    }
    return lock;
  }

  /** Sends the whole database as a .sql.gz file and notes in the activity log that it was made. */
  async sendBackup(res: Response) {
    const now = new Date();
    const file = `billing-backup-${now.toISOString().slice(0, 19).replace(/[:T]/g, "-")}.sql.gz`;
    res.setHeader("Content-Type", "application/gzip");
    res.setHeader("Content-Disposition", `attachment; filename="${file}"`);
    const gzip = createGzip();
    gzip.on("error", () => undefined);
    gzip.pipe(res);
    // Browser closed in the middle: nobody takes the data any more, so stop reading the tables
    res.once("close", () => {
      if (!res.writableFinished)
        gzip.destroy(new Error("The download was stopped"));
    });
    try {
      await writeBackup(this.prisma, async (text) => {
        if (gzip.destroyed) throw new Error("The download was stopped");
        if (!gzip.write(text)) await once(gzip, "drain");
      });
      gzip.end();
      await finished(res);
    } catch (error) {
      if (!res.headersSent) {
        gzip.unpipe(res);
        res.removeHeader("Content-Type");
        res.removeHeader("Content-Disposition");
        throw error;
      }
      // A half file must not look like a complete one: break the connection
      this.logger.error(`Backup not finished: ${(error as Error).message}`);
      res.destroy();
      return;
    }
    await this.prisma.auditLog.create({
      data: {
        userId: requestContext.getStore()?.userId ?? null,
        action: BACKUP_ACTION,
        entityType: "Database",
        entityId: file,
      },
    });
  }

  private async figures(year: number): Promise<Figure[]> {
    const { summary } = await this.reports.getAnnualReport({ year });
    const sheet = await this.reports.getBalanceSheetReport({
      endDate: `${year + 1}-03-31`,
    });
    const group = `Year ${financialYearLabel(year)}`;
    const total = (item: string, amount: number) => ({ group, item, amount });
    return [
      total("Sales (with tax)", summary.totalTurnover),
      total("Sales returned", summary.totalSalesReturned),
      total("Purchases (with tax)", summary.totalPurchases),
      total("Purchases returned", summary.totalPurchasesReturned),
      total("Expenses", summary.totalExpenses),
      total("Net profit", summary.totalNetProfit),
      ...sheet.data.map((r) => ({
        group: r.category,
        item: r.item,
        amount: r.amount,
      })),
    ];
  }

  private async checks(year: number): Promise<Check[]> {
    const { gte, lte } = financialYearRange(year);
    const lastDay = `${year + 1}-03-31`;
    const inYear = { gte, lte };
    const open = {
      deletedAt: null,
      status: { notIn: [...POSTED_STATUS_VALUES, "Cancelled", "CANCELLED"] },
    };
    const [trial, sales, purchases, stock, moved, dues, backup] =
      await Promise.all([
        this.reports.getTrialBalance({ endDate: lastDay }),
        this.prisma.sale.count({ where: { ...open, saleDate: inYear } }),
        this.prisma.purchase.count({
          where: { ...open, purchaseDate: inYear },
        }),
        this.reports.getStockReport({ endDate: lastDay, limit: 10000 }),
        this.integrity.checkStock(),
        this.integrity.checkReceivables(),
        this.prisma.auditLog.findFirst({
          where: {
            action: BACKUP_ACTION,
            entityType: "Database",
            createdAt: { gte: new Date(Date.now() - 24 * HOURS) },
          },
          orderBy: { id: "desc" },
        }),
      ]);
    const below = stock.data.filter((r) => r.quantity < 0);
    const noCost = stock.data.filter((r) => r.quantity > 0 && !r.unitCost);
    return [
      {
        key: "ended",
        required: true,
        ok: financialYearOf(new Date()) > year,
        text: `The year has ended on 31 March ${year + 1}.`,
      },
      {
        key: "trial-balance",
        required: true,
        ok: trial.summary.isBalanced,
        text: trial.summary.isBalanced
          ? "Trial Balance: debit and credit are equal."
          : `Trial Balance: debit and credit differ by ₹${trial.summary.difference}.`,
      },
      {
        key: "open-bills",
        required: false,
        ok: sales + purchases === 0,
        text:
          sales + purchases === 0
            ? "No pending or draft bills in this year."
            : `${sales} sale(s) and ${purchases} purchase(s) of this year are still pending or draft. They do not count in the accounts and cannot be completed after closing.`,
      },
      {
        key: "stock-below-zero",
        required: false,
        ok: below.length === 0,
        text:
          below.length === 0
            ? `No product was below 0 on 31 March ${year + 1}.`
            : `Stock below 0 on 31 March ${year + 1}: ${names(below.map((r) => r.productName))}. A purchase bill is missing or has a later date than the sale.`,
      },
      {
        key: "stock-cost",
        required: false,
        ok: noCost.length === 0,
        text:
          noCost.length === 0
            ? "Every product in stock has a purchase cost."
            : `No purchase cost: ${names(noCost.map((r) => r.productName))}. This stock counts as ₹0.`,
      },
      {
        key: "stock-movements",
        required: false,
        ok: moved.mismatches.length === 0,
        text:
          moved.mismatches.length === 0
            ? "Stock agrees with its movements."
            : `Stock does not agree with its movements: ${names(moved.mismatches.map((m) => m.productName))}.`,
      },
      {
        key: "customer-dues",
        required: false,
        ok: dues.issues.length === 0,
        text:
          dues.issues.length === 0
            ? "Customer balances agree with their bills and payments."
            : `Customer balances do not agree with their bills: ${names(dues.issues.map((i) => i.name))}.`,
      },
      {
        key: "backup",
        required: true,
        ok: !!backup,
        text: backup
          ? "A backup was downloaded in the last 24 hours."
          : "No backup was downloaded in the last 24 hours.",
      },
    ];
  }
}
