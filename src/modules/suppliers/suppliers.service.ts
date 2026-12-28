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
import { CreateSupplierDto } from "./dto/create-supplier.dto";
import { UpdateSupplierDto } from "./dto/update-supplier.dto";

/**
 * Balance of a supplier = opening balance + bills - returns - payments.
 *
 * A bill's own previousDue / advancePayment only show what the balance was when it was printed.
 * They are never read here: a correction of the balance is its own "adjustment" payment.
 */
export function calculateSupplierLedger(
  purchases: any[],
  payments: any[],
  openingBalance: any = 0,
): number {
  let balance = Number(openingBalance || 0);

  // Only posted documents (Completed / Received) are owed - same rule as stock (audit SAL-08)
  for (const d of (purchases || []).filter((x) => isStockedStatus(x.status))) {
    const returned = (d.returns || []).reduce(
      (sum: number, r: any) => sum + Number(r.totalAmount || 0),
      0,
    );
    balance += Number(d.grandTotal || d.total || 0) - returned;
  }

  for (const p of payments || []) {
    const type = String(p.type || "pay").toLowerCase();
    if (["pay", "paid", "adjustment_debit"].includes(type))
      balance -= Number(p.amount || 0);
    else if (["receive", "received", "adjustment_credit"].includes(type))
      balance += Number(p.amount || 0);
  }

  return Number(balance.toFixed(2));
}

export async function recalculateSupplierBalance(
  prisma: any,
  supplierId: number,
): Promise<number> {
  const supplier = await prisma.supplier.findUnique({
    where: { id: supplierId },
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
      purchases: {
        where: {
          deletedAt: null,
          status: { in: POSTED_STATUS_VALUES },
        },
        select: {
          id: true,
          invoiceNumber: true,
          status: true,
          grandTotal: true,
          purchaseDate: true,
          createdAt: true,
          returns: {
            where: { deletedAt: null },
            select: { totalAmount: true },
          },
        },
      },
    },
  });

  if (!supplier) return 0;
  const balance = calculateSupplierLedger(
    supplier.purchases,
    supplier.payments,
    (supplier as any).openingBalance,
  );
  await prisma.supplier.update({
    where: { id: supplierId },
    data: {
      outstandingBalance: balance,
    },
  });
  return balance;
}

@Injectable()
export class SuppliersService {
  private readonly logger = new Logger(SuppliersService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Recalculate every supplier's balance from the ledger and report what changed.
   * Replaces the old silent recalculation on every server start (audit PAY-05).
   */
  async recalculateAllBalances() {
    const rows = await this.prisma.supplier.findMany({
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
      const after = await recalculateSupplierBalance(this.prisma, r.id);
      if (Math.abs(after - before) > 0.009)
        changed.push({ id: r.id, name: r.name, before, after });
    }
    this.logger.log(
      `Recalculated ${rows.length} supplier balances; ${changed.length} changed`,
    );
    return { total: rows.length, changed };
  }

  async create(createSupplierDto: CreateSupplierDto, user?: ActingUser) {
    const existing = await this.prisma.supplier.findFirst({
      where: { name: createSupplierDto.name, deletedAt: null },
    });
    if (existing) {
      throw new ConflictException("Supplier name already exists");
    }

    const openingBalance = createSupplierDto.openingBalance ?? 0;
    if (openingBalance)
      assertMayChangeOpening(user, "suppliers:adjust_balance");
    const created = await this.prisma.supplier.create({
      data: {
        ...createSupplierDto,
        openingBalance,
        outstandingBalance: openingBalance,
      },
    });
    return { ...created, outstandingBalance: openingBalance };
  }

  async findAll() {
    const suppliers = await this.prisma.supplier.findMany({
      where: { deletedAt: null },
      orderBy: { id: "desc" },
    });

    return suppliers.map((s) => ({
      ...s,
      outstandingBalance: Number(s.outstandingBalance || 0),
    }));
  }

  async findOne(id: number) {
    const item = await this.prisma.supplier.findFirst({
      where: { id, deletedAt: null },
    });

    if (!item) {
      throw new NotFoundException(`Supplier with ID ${id} not found`);
    }

    return {
      ...item,
      outstandingBalance: Number(item.outstandingBalance || 0),
    };
  }

  async update(
    id: number,
    updateSupplierDto: UpdateSupplierDto,
    user?: ActingUser,
  ) {
    const item = await this.prisma.supplier.findFirst({
      where: { id, deletedAt: null },
    });

    if (!item) {
      throw new NotFoundException(`Supplier with ID ${id} not found`);
    }

    if (updateSupplierDto.name && updateSupplierDto.name !== item.name) {
      const existing = await this.prisma.supplier.findFirst({
        where: {
          name: updateSupplierDto.name,
          id: { not: id },
          deletedAt: null,
        },
      });
      if (existing) {
        throw new ConflictException("Supplier name already exists");
      }
    }

    const opening = updateSupplierDto.openingBalance ?? undefined;
    const openingChanged =
      opening !== undefined && opening !== Number(item.openingBalance || 0);
    if (openingChanged)
      assertMayChangeOpening(user, "suppliers:adjust_balance");

    await this.prisma.$transaction(async (tx) => {
      if (openingChanged) {
        await lockParties(tx, "purchase", [id]);
        await assertYearOpen(tx, item.createdAt);
      }
      await tx.supplier.update({
        where: { id },
        data: {
          ...updateSupplierDto,
          openingBalance: opening,
          version: { increment: 1 },
        },
      });
      if (openingChanged) await recalculateSupplierBalance(tx, id);
    });

    return this.findOne(id);
  }

  async remove(id: number) {
    const item = await this.prisma.supplier.findFirst({
      where: { id, deletedAt: null },
    });

    if (!item) {
      throw new NotFoundException(`Supplier with ID ${id} not found`);
    }

    // Deleting the supplier would make the open balance disappear from every list and report
    const balance = Number(item.outstandingBalance || 0);
    if (Math.abs(balance) >= 0.01) {
      throw new BadRequestException(
        `${item.name} has ${balance > 0 ? "a due" : "an advance"} of ₹${Math.abs(balance).toFixed(2)}. Settle it before deleting.`,
      );
    }

    return this.prisma.supplier.update({
      where: { id },
      data: {
        deletedAt: new Date(),
        version: { increment: 1 },
      },
    });
  }

  async recalculateBalance(supplierId: number, tx?: any): Promise<number> {
    return recalculateSupplierBalance(tx || this.prisma, supplierId);
  }
}
