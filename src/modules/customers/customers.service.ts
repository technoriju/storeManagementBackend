import {
  BadRequestException,
  Injectable,
  NotFoundException,
  ConflictException,
  Logger,
} from "@nestjs/common";
import {
  isStockedStatus,
  POSTED_STATUS_VALUES,
} from "../inventory/stock-ledger.helper";
import { assertYearOpen } from "../../common/financial-year";
import {
  assertMayChangeOpening,
  ActingUser,
} from "../../common/opening-balance";
import { lockParties } from "../payments/allocation.helper";
import { PrismaService } from "../../infrastructure/data-access/prisma/prisma.service";
import { CreateCustomerDto } from "./dto/create-customer.dto";
import { UpdateCustomerDto } from "./dto/update-customer.dto";

/**
 * Balance of a customer = opening balance + bills - returns - payments.
 *
 * A bill's own previousDue / advancePayment only show what the balance was when it was printed.
 * They are never read here: a correction of the balance is its own "adjustment" payment.
 */
export function calculateCustomerLedger(
  sales: any[],
  payments: any[],
  openingBalance: any = 0,
): number {
  let balance = Number(openingBalance || 0);

  // Only posted documents (Completed / Received) are owed - same rule as stock (audit SAL-08)
  for (const d of (sales || []).filter((x) => isStockedStatus(x.status))) {
    const returned = (d.returns || []).reduce(
      (sum: number, r: any) => sum + Number(r.totalAmount || 0),
      0,
    );
    balance += Number(d.grandTotal || d.total || 0) - returned;
  }

  for (const p of payments || []) {
    const type = String(p.type || "receive").toLowerCase();
    if (["receive", "received", "adjustment_credit"].includes(type))
      balance -= Number(p.amount || 0);
    else if (["pay", "paid", "adjustment_debit"].includes(type))
      balance += Number(p.amount || 0);
  }

  return Number(balance.toFixed(2));
}

export async function recalculateCustomerBalance(
  prisma: any,
  customerId: number,
): Promise<number> {
  const customer = await prisma.customer.findUnique({
    where: { id: customerId },
    include: {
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
        },
      },
      sales: {
        where: {
          deletedAt: null,
          status: { in: POSTED_STATUS_VALUES },
        },
        select: {
          id: true,
          invoiceNumber: true,
          status: true,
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

  if (!customer) return 0;
  const balance = calculateCustomerLedger(
    customer.sales,
    customer.payments,
    (customer as any).openingBalance,
  );
  await prisma.customer.update({
    where: { id: customerId },
    data: {
      outstandingBalance: balance,
    },
  });
  return balance;
}

@Injectable()
export class CustomersService {
  private readonly logger = new Logger(CustomersService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Recalculate every customer's balance from the ledger and report what changed.
   * Replaces the old silent recalculation on every server start (audit PAY-05).
   */
  async recalculateAllBalances() {
    const rows = await this.prisma.customer.findMany({
      where: { deletedAt: null },
      select: { id: true, name: true, outstandingBalance: true },
    });
    const changed: Array<{
      id: number;
      name: string;
      before: number;
      after: number;
    }> = [];
    for (const r of rows) {
      const before = Number(r.outstandingBalance || 0);
      const after = await recalculateCustomerBalance(this.prisma, r.id);
      if (Math.abs(after - before) > 0.009)
        changed.push({ id: r.id, name: r.name, before, after });
    }
    this.logger.log(
      `Recalculated ${rows.length} customer balances; ${changed.length} changed`,
    );
    return { total: rows.length, changed };
  }

  async create(createCustomerDto: CreateCustomerDto, user?: ActingUser) {
    // Two real customers can share a name; only the same phone (or the same name with no phone
    // on either record, i.e. a retried request) is treated as the same customer (audit PAY-06).
    const phone = (createCustomerDto as any).phone
      ? String((createCustomerDto as any).phone).trim()
      : "";
    const existing = phone
      ? await this.prisma.customer.findFirst({
          where: { phone, deletedAt: null },
        })
      : await this.prisma.customer.findFirst({
          where: {
            name: createCustomerDto.name,
            deletedAt: null,
            OR: [{ phone: null }, { phone: "" }],
          },
        });
    if (existing) {
      return existing;
    }

    const openingBalance = createCustomerDto.openingBalance ?? 0;
    if (openingBalance)
      assertMayChangeOpening(user, "customers:adjust_balance");
    const created = await this.prisma.customer.create({
      data: {
        ...createCustomerDto,
        openingBalance,
        outstandingBalance: openingBalance,
      },
    });
    return created;
  }

  public calculateOutstanding(sales: any[], payments: any[]): number {
    return calculateCustomerLedger(sales, payments);
  }

  public async recalculateBalance(
    customerId: number,
    tx?: any,
  ): Promise<number> {
    return recalculateCustomerBalance(tx || this.prisma, customerId);
  }

  async findAll() {
    return this.prisma.customer.findMany({
      where: { deletedAt: null },
      orderBy: { id: "desc" },
    });
  }

  async findOne(id: number) {
    const item = await this.prisma.customer.findFirst({
      where: { id, deletedAt: null },
    });

    if (!item) {
      throw new NotFoundException(`Customer with ID ${id} not found`);
    }

    return item;
  }

  async update(
    id: number,
    updateCustomerDto: UpdateCustomerDto,
    user?: ActingUser,
  ) {
    const item = await this.prisma.customer.findFirst({
      where: { id, deletedAt: null },
    });

    if (!item) {
      throw new NotFoundException(`Customer with ID ${id} not found`);
    }

    if (updateCustomerDto.name && updateCustomerDto.name !== item.name) {
      const existing = await this.prisma.customer.findFirst({
        where: {
          name: updateCustomerDto.name,
          id: { not: id },
          deletedAt: null,
        },
      });
      if (existing) {
        throw new ConflictException("Customer name already exists");
      }
    }

    const opening = updateCustomerDto.openingBalance ?? undefined;
    const openingChanged =
      opening !== undefined && opening !== Number(item.openingBalance || 0);
    if (openingChanged)
      assertMayChangeOpening(user, "customers:adjust_balance");

    await this.prisma.$transaction(async (tx) => {
      if (openingChanged) {
        await lockParties(tx, "sale", [id]);
        await assertYearOpen(tx, item.createdAt);
      }
      await tx.customer.update({
        where: { id },
        data: {
          ...updateCustomerDto,
          openingBalance: opening,
          version: { increment: 1 },
        },
      });
      if (openingChanged) await recalculateCustomerBalance(tx, id);
    });

    return this.findOne(id);
  }

  async remove(id: number) {
    const item = await this.prisma.customer.findFirst({
      where: { id, deletedAt: null },
    });

    if (!item) {
      throw new NotFoundException(`Customer with ID ${id} not found`);
    }

    // Deleting the customer would make the open balance disappear from every list and report
    const balance = Number(item.outstandingBalance || 0);
    if (Math.abs(balance) >= 0.01) {
      throw new BadRequestException(
        `${item.name} has ${balance > 0 ? "a due" : "an advance"} of ₹${Math.abs(balance).toFixed(2)}. Settle it before deleting.`,
      );
    }

    return this.prisma.customer.update({
      where: { id },
      data: {
        deletedAt: new Date(),
        version: { increment: 1 },
      },
    });
  }
}
