import { Injectable, Logger } from "@nestjs/common";
import { PrismaService } from "../../infrastructure/data-access/prisma/prisma.service";
import { calculateCustomerLedger } from "../customers/customers.service";
import {
  isStockedStatus,
  POSTED_STATUS_VALUES,
} from "../inventory/stock-ledger.helper";
import { linkAmount } from "../payments/allocation.helper";

/**
 * Read-only reconciliation (audit STK-05, PAY-02).
 * - Stock: every StockBalance must equal the sum of the signed baseQuantity of its stock
 *   transactions (every movement type stores a signed quantity).
 * - Receivables: Customer.outstandingBalance must equal the ledger recomputed from sales and
 *   payments, and must also equal the posted invoice dues less the payments (or parts of them)
 *   that are not applied to a posted invoice.
 * Nothing is written.
 */
@Injectable()
export class IntegrityService {
  private readonly logger = new Logger(IntegrityService.name);

  constructor(private prisma: PrismaService) {}

  async checkStock() {
    const [balances, sums] = await Promise.all([
      this.prisma.stockBalance.findMany({
        where: { deletedAt: null },
        select: {
          productId: true,
          warehouseId: true,
          quantity: true,
          product: { select: { name: true } },
        },
      }),
      this.prisma.stockTransaction.groupBy({
        by: ["productId", "warehouseId"],
        where: { deletedAt: null },
        _sum: { baseQuantity: true },
      }),
    ]);
    const expected = new Map<string, number>();
    for (const s of sums)
      expected.set(
        `${s.productId}:${s.warehouseId}`,
        Number(s._sum.baseQuantity || 0),
      );

    const mismatches = [];
    for (const b of balances) {
      const exp = expected.get(`${b.productId}:${b.warehouseId}`) ?? 0;
      const found = Number(b.quantity);
      if (Math.abs(exp - found) > 0.001) {
        mismatches.push({
          productId: b.productId.toString(),
          productName: b.product?.name,
          warehouseId: b.warehouseId,
          balance: found,
          fromTransactions: Number(exp.toFixed(4)),
          difference: Number((found - exp).toFixed(4)),
        });
      }
    }
    const negative = balances
      .filter((b) => Number(b.quantity) < 0)
      .map((b) => ({
        productId: b.productId.toString(),
        productName: b.product?.name,
        warehouseId: b.warehouseId,
        balance: Number(b.quantity),
      }));
    return { checked: balances.length, mismatches, negative };
  }

  async checkReceivables() {
    const customers = await this.prisma.customer.findMany({
      where: { deletedAt: null },
      select: {
        id: true,
        name: true,
        outstandingBalance: true,
        openingBalance: true,
        payments: {
          where: { deletedAt: null },
          select: {
            id: true,
            amount: true,
            type: true,
            referenceNumber: true,
            paymentDate: true,
            createdAt: true,
            paymentMethod: true,
            salePayments: {
              where: { deletedAt: null },
              select: {
                allocatedAmount: true,
                sale: { select: { status: true, deletedAt: true } },
              },
            },
          },
        },
        sales: {
          where: { deletedAt: null, status: { in: POSTED_STATUS_VALUES } },
          select: {
            id: true,
            invoiceNumber: true,
            status: true,
            due: true,
            grandTotal: true,
            saleDate: true,
            createdAt: true,
            returns: {
              where: { deletedAt: null },
              select: { totalAmount: true },
            },
          },
        },
      },
    });
    const issues = [];
    for (const c of customers) {
      const ledger = calculateCustomerLedger(
        c.sales,
        c.payments,
        c.openingBalance,
      );
      const stored = Number(c.outstandingBalance || 0);
      const invoiceDues = Number(
        c.sales.reduce((s, x) => s + Number(x.due || 0), 0).toFixed(2),
      );
      const applied = c.payments
        .flatMap((p) => p.salePayments.map((l) => ({ p, l })))
        .filter(({ l }) => !l.sale.deletedAt && isStockedStatus(l.sale.status))
        .reduce((s, { p, l }) => s + linkAmount(l, p), 0);
      // Advances (minus) and refunds / corrections (plus) that belong to no invoice
      const notOnInvoices = Number(
        (
          calculateCustomerLedger([], c.payments, c.openingBalance) + applied
        ).toFixed(2),
      );
      if (
        Math.abs(ledger - stored) > 0.009 ||
        Math.abs(ledger - (invoiceDues + notOnInvoices)) > 0.009
      ) {
        issues.push({
          customerId: c.id,
          name: c.name,
          storedBalance: stored,
          ledgerBalance: ledger,
          sumOfInvoiceDues: invoiceDues,
          notOnInvoices,
        });
      }
    }
    return { checked: customers.length, issues };
  }

  async checkDataIntegrity() {
    const stock = await this.checkStock();
    const receivables = await this.checkReceivables();
    const total =
      stock.mismatches.length +
      stock.negative.length +
      receivables.issues.length;
    if (total > 0) this.logger.warn(`Integrity check: ${total} issue(s) found`);
    else this.logger.log("Integrity check passed");
    return { stock, receivables };
  }
}
