import {
  Injectable,
  ConflictException,
  NotFoundException,
  BadRequestException,
} from "@nestjs/common";
import { assertYearOpen } from "../../common/financial-year";
import { PrismaService } from "../../infrastructure/data-access/prisma/prisma.service";
import { CreateBankAccountDto } from "./dto/create-bank-account.dto";
import { UpdateBankAccountDto } from "./dto/update-bank-account.dto";
import { CreateMoneyTransferDto } from "./dto/create-money-transfer.dto";
import { normalizePaymentType } from "../payments/payment-types";
import { readJsonSetting } from "../../common/gst";
import {
  moveAccount,
  PAYMENT_ACCOUNTS_KEY,
} from "../payments/payment-account.helper";

@Injectable()
export class BankingService {
  constructor(private readonly prisma: PrismaService) {}

  // ==========================================
  // BANK ACCOUNTS
  // ==========================================

  async findAllAccounts() {
    const accounts = await this.prisma.bankAccount.findMany({
      where: { deletedAt: null },
      orderBy: { id: "asc" },
    });

    if (accounts.length === 0) {
      await this.prisma.bankAccount.createMany({
        data: [
          {
            accountName: "Cash in Hand",
            accountType: "CASH",
            openingBalance: 0,
            currentBalance: 0,
            status: "ACTIVE",
          },
          {
            accountName: "Main Bank Account",
            bankName: "Primary Bank",
            accountNumber: "0000000000",
            accountType: "BANK",
            openingBalance: 0,
            currentBalance: 0,
            status: "ACTIVE",
          },
        ],
      });
      return this.prisma.bankAccount.findMany({
        where: { deletedAt: null },
        orderBy: { id: "asc" },
      });
    }

    return accounts;
  }

  async findOneAccount(id: number) {
    const account = await this.prisma.bankAccount.findFirst({
      where: { id, deletedAt: null },
    });
    if (!account) {
      throw new NotFoundException(`Bank account ${id} not found`);
    }
    return account;
  }

  async createAccount(dto: CreateBankAccountDto) {
    const openingBal = Number(dto.openingBalance || 0);
    return this.prisma.bankAccount.create({
      data: {
        accountName: dto.accountName,
        accountNumber: dto.accountNumber || null,
        bankName: dto.bankName || null,
        branchName: dto.branchName || null,
        ifscCode: dto.ifscCode || null,
        accountType: dto.accountType || "BANK",
        openingBalance: openingBal,
        currentBalance: openingBal,
        status: dto.status || "ACTIVE",
        deviceId: dto.deviceId || null,
      },
    });
  }

  async updateAccount(id: number, dto: UpdateBankAccountDto) {
    const account = await this.findOneAccount(id);

    const updateData: any = {
      version: { increment: 1 },
    };

    if (dto.accountName !== undefined) updateData.accountName = dto.accountName;
    if (dto.accountNumber !== undefined)
      updateData.accountNumber = dto.accountNumber;
    if (dto.bankName !== undefined) updateData.bankName = dto.bankName;
    if (dto.branchName !== undefined) updateData.branchName = dto.branchName;
    if (dto.ifscCode !== undefined) updateData.ifscCode = dto.ifscCode;
    if (dto.accountType !== undefined) updateData.accountType = dto.accountType;
    if (dto.status !== undefined) updateData.status = dto.status;

    if (dto.openingBalance !== undefined) {
      const diff = Number(dto.openingBalance) - Number(account.openingBalance);
      if (diff) await assertYearOpen(this.prisma, account.createdAt);
      updateData.openingBalance = Number(dto.openingBalance);
      // Once the real balance was typed in, the opening balance is part of it
      if (!account.linkStartAt) updateData.currentBalance = { increment: diff };
    }
    if (dto.realBalance !== undefined) {
      updateData.linkStartAt = new Date();
      updateData.linkStartBalance = Number(dto.realBalance);
      updateData.currentBalance = Number(dto.realBalance);
    }

    return this.prisma.bankAccount.update({
      where: { id },
      data: updateData,
    });
  }

  async removeAccount(id: number) {
    await this.findOneAccount(id);
    const map = await readJsonSetting(this.prisma, PAYMENT_ACCOUNTS_KEY);
    if (map && Object.values(map).some((v) => Number(v) === id))
      throw new ConflictException(
        "This account is used for new payments (Settings > Payment Accounts). Choose another account there first.",
      );
    return this.prisma.bankAccount.update({
      where: { id },
      data: {
        deletedAt: new Date(),
        status: "DELETED",
        version: { increment: 1 },
      },
    });
  }

  // ==========================================
  // MONEY TRANSFERS
  // ==========================================

  async findAllTransfers(query?: any) {
    const where: any = { deletedAt: null };

    if (query?.fromAccountId) {
      where.fromAccountId = Number(query.fromAccountId);
    }
    if (query?.toAccountId) {
      where.toAccountId = Number(query.toAccountId);
    }
    if (query?.search) {
      where.OR = [
        { reference: { contains: query.search } },
        { description: { contains: query.search } },
      ];
    }

    return this.prisma.moneyTransfer.findMany({
      where,
      orderBy: { transferDate: "desc" },
      include: {
        fromAccount: {
          select: { id: true, accountName: true, accountType: true },
        },
        toAccount: {
          select: { id: true, accountName: true, accountType: true },
        },
      },
    });
  }

  async createTransfer(dto: CreateMoneyTransferDto) {
    if (dto.clientRequestId) {
      const saved = await this.prisma.moneyTransfer.findUnique({
        where: { clientRequestId: dto.clientRequestId },
      });
      if (saved) return saved;
    }

    if (dto.fromAccountId === dto.toAccountId) {
      throw new BadRequestException(
        "From Account and To Account cannot be the same",
      );
    }

    const amount = Number(dto.amount);
    if (isNaN(amount) || amount <= 0) {
      throw new BadRequestException("Transfer amount must be greater than 0");
    }

    const fromAcc = await this.findOneAccount(dto.fromAccountId);
    const toAcc = await this.findOneAccount(dto.toAccountId);

    const transferDate = dto.transferDate
      ? new Date(dto.transferDate)
      : new Date();

    return this.prisma.$transaction(async (tx) => {
      await assertYearOpen(tx, transferDate);
      // 1. Deduct from source, only while it holds the money
      const taken = await tx.bankAccount.updateMany({
        where: { id: fromAcc.id, currentBalance: { gte: amount } },
        data: {
          currentBalance: { decrement: amount },
          version: { increment: 1 },
        },
      });
      if (taken.count !== 1)
        throw new BadRequestException(
          `${fromAcc.accountName} holds only ${Number(fromAcc.currentBalance).toFixed(2)}. A transfer cannot be larger than the balance.`,
        );

      // 2. Add to destination
      await tx.bankAccount.update({
        where: { id: toAcc.id },
        data: {
          currentBalance: { increment: amount },
          version: { increment: 1 },
        },
      });

      // 3. Create transfer record
      return tx.moneyTransfer.create({
        data: {
          transferDate,
          fromAccountId: fromAcc.id,
          toAccountId: toAcc.id,
          amount,
          reference: dto.reference || null,
          description: dto.description || null,
          deviceId: dto.deviceId || null,
          clientRequestId: dto.clientRequestId || null,
        },
        include: {
          fromAccount: {
            select: { id: true, accountName: true, accountType: true },
          },
          toAccount: {
            select: { id: true, accountName: true, accountType: true },
          },
        },
      });
    });
  }

  async removeTransfer(id: string | number) {
    const transferId = BigInt(id);
    const transfer = await this.prisma.moneyTransfer.findFirst({
      where: { id: transferId, deletedAt: null },
    });
    if (!transfer) {
      throw new NotFoundException(`Transfer ${id} not found`);
    }

    const amount = Number(transfer.amount);

    return this.prisma.$transaction(async (tx) => {
      // Claim the row so a double delete cannot reverse the balances twice
      const claimed = await tx.moneyTransfer.updateMany({
        where: { id: transferId, deletedAt: null },
        data: {
          deletedAt: new Date(),
          status: "CANCELLED",
          version: { increment: 1 },
        },
      });
      if (claimed.count !== 1)
        throw new NotFoundException(`Transfer ${id} not found`);
      await assertYearOpen(tx, transfer.transferDate);

      // Reverse balances
      await moveAccount(tx, transfer.fromAccountId, amount, transfer.createdAt);
      await moveAccount(tx, transfer.toAccountId, -amount, transfer.createdAt);

      return { ...transfer, deletedAt: new Date(), status: "CANCELLED" };
    });
  }

  // ==========================================
  // ACCOUNT STATEMENT
  // ==========================================

  async getAccountStatement(accountId: number, query?: any) {
    const account = await this.findOneAccount(accountId);

    // After the owner typed in the real balance the statement starts there
    const since = account.linkStartAt
      ? { createdAt: { gt: account.linkStartAt } }
      : {};
    const own = { bankAccountId: accountId, deletedAt: null, ...since };
    const [transfersIn, transfersOut, payments, expenses, incomes] =
      await Promise.all([
        this.prisma.moneyTransfer.findMany({
          where: { toAccountId: accountId, deletedAt: null, ...since },
          include: { fromAccount: { select: { accountName: true } } },
        }),
        this.prisma.moneyTransfer.findMany({
          where: { fromAccountId: accountId, deletedAt: null, ...since },
          include: { toAccount: { select: { accountName: true } } },
        }),
        this.prisma.payment.findMany({
          where: own,
          include: {
            customer: { select: { name: true } },
            supplier: { select: { name: true } },
          },
        }),
        this.prisma.expense.findMany({ where: own }),
        this.prisma.income.findMany({ where: own }),
      ]);

    const rows: any[] = [];
    const note = (text?: string | null) => (text ? " - " + text : "");

    for (const t of transfersIn) {
      rows.push({
        id: `tin-${t.id}`,
        date: t.transferDate,
        createdAt: t.createdAt,
        type: "TRANSFER_IN",
        reference: t.reference || `TRF-${t.id}`,
        description: `Transfer from ${t.fromAccount.accountName}${note(t.description)}`,
        debit: 0,
        credit: Number(t.amount),
      });
    }

    for (const t of transfersOut) {
      rows.push({
        id: `tout-${t.id}`,
        date: t.transferDate,
        createdAt: t.createdAt,
        type: "TRANSFER_OUT",
        reference: t.reference || `TRF-${t.id}`,
        description: `Transfer to ${t.toAccount.accountName}${note(t.description)}`,
        debit: Number(t.amount),
        credit: 0,
      });
    }

    for (const p of payments) {
      const received = normalizePaymentType(p.type) === "receive";
      const party = p.customer?.name || p.supplier?.name || "Walk-in customer";
      rows.push({
        id: `pay-${p.id}`,
        date: p.paymentDate,
        createdAt: p.createdAt,
        type: received ? "RECEIPT" : "PAYMENT",
        reference: p.referenceNumber || `PAY-${p.id}`,
        description: `${received ? "Received from" : "Paid to"} ${party} (${p.paymentMethod})`,
        debit: received ? 0 : Number(p.amount),
        credit: received ? Number(p.amount) : 0,
      });
    }

    for (const e of expenses) {
      rows.push({
        id: `exp-${e.id}`,
        date: e.expenseDate,
        createdAt: e.createdAt,
        type: "EXPENSE",
        reference: e.reference || `EXP-${e.id}`,
        description: `Expense: ${e.category}${note(e.description)}`,
        debit: Number(e.amount),
        credit: 0,
      });
    }

    for (const n of incomes) {
      rows.push({
        id: `inc-${n.id}`,
        date: n.incomeDate,
        createdAt: n.createdAt,
        type: "INCOME",
        reference: n.reference || `INC-${n.id}`,
        description: `Income: ${n.category}${note(n.description)}`,
        debit: 0,
        credit: Number(n.amount),
      });
    }

    // Sort chronologically; entries of one moment in the order they were made
    const at = (d: any) => new Date(d).getTime();
    rows.sort(
      (a, b) => at(a.date) - at(b.date) || at(a.createdAt) - at(b.createdAt),
    );

    // A period starts with the balance of the entries before it
    const from = query?.startDate
      ? new Date(query.startDate).setHours(0, 0, 0, 0)
      : -Infinity;
    const until = query?.endDate
      ? new Date(query.endDate).setHours(23, 59, 59, 999)
      : Infinity;
    const openingBalance = Number(
      rows
        .filter((r) => at(r.date) < from)
        .reduce(
          (sum, r) => sum + r.credit - r.debit,
          Number(
            account.linkStartAt
              ? account.linkStartBalance
              : account.openingBalance,
          ),
        )
        .toFixed(2),
    );
    const period = rows.filter(
      (r) => at(r.date) >= from && at(r.date) <= until,
    );
    let runningBalance = openingBalance;
    let totalDebit = 0;
    let totalCredit = 0;

    const statementEntries = period.map((r) => {
      totalDebit += r.debit;
      totalCredit += r.credit;
      runningBalance = runningBalance + r.credit - r.debit;
      return {
        ...r,
        balance: Number(runningBalance.toFixed(2)),
      };
    });

    return {
      account: {
        id: account.id,
        accountName: account.accountName,
        accountType: account.accountType,
        bankName: account.bankName,
        accountNumber: account.accountNumber,
        openingBalance,
        openingDate: account.linkStartAt,
        currentBalance: Number(account.currentBalance),
      },
      summary: {
        openingBalance,
        totalDebit: Number(totalDebit.toFixed(2)),
        totalCredit: Number(totalCredit.toFixed(2)),
        closingBalance:
          until === Infinity
            ? Number(account.currentBalance)
            : Number(runningBalance.toFixed(2)),
      },
      entries: statementEntries,
    };
  }
}
