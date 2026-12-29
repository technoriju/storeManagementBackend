import {
  Injectable,
  NotFoundException,
  BadRequestException,
  Logger,
} from "@nestjs/common";
import { assertYearOpen } from "../../common/financial-year";
import { PrismaService } from "../../infrastructure/data-access/prisma/prisma.service";
import { CreatePaymentDto } from "./dto/create-payment.dto";
import { UpdatePaymentDto } from "./dto/update-payment.dto";
import { QueryPaymentsDto } from "./dto/query-payments.dto";
import { recalculateCustomerBalance } from "../customers/customers.service";
import { recalculateSupplierBalance } from "../suppliers/suppliers.service";
import {
  allocateToOpenDocuments,
  ledgerSide,
  linkAmount,
  lockParties,
  money,
  moveDocumentPaid,
  PartyKind,
  setLinkAllocation,
} from "./allocation.helper";
import { normalizePaymentMethod, normalizePaymentType } from "./payment-types";
import { accountForMethod, moveAccount } from "./payment-account.helper";

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(private readonly prisma: PrismaService) {}

  // ---------------------------------------------------------------------------
  // Invoice helpers
  // ---------------------------------------------------------------------------

  /** Active links of a payment to sales and purchases. */
  private async linksOf(tx: any, paymentId: bigint) {
    const sale = await tx.salePayment.findMany({
      where: { paymentId, deletedAt: null },
      orderBy: { id: "desc" },
    });
    const purchase = await tx.purchasePayment.findMany({
      where: { paymentId, deletedAt: null },
      orderBy: { id: "desc" },
    });
    return [
      ...sale.map((l: any) => ({
        ...l,
        kind: "sale" as PartyKind,
        docId: l.saleId,
      })),
      ...purchase.map((l: any) => ({
        ...l,
        kind: "purchase" as PartyKind,
        docId: l.purchaseId,
      })),
    ];
  }

  /**
   * Keep invoices in step with a payment whose amount changed (newAmount = 0 when deleted).
   * Uses the per-link allocated amount, so a payment spread over several invoices is handled too
   * (audit PAY-01). When the payment shrinks, the newest allocations give back first.
   */
  private async adjustLinkedDocuments(
    tx: any,
    paymentId: bigint,
    oldAmount: number,
    newAmount: number,
  ) {
    const links = await this.linksOf(tx, paymentId);
    if (links.length === 0) return;
    const payment = { amount: oldAmount };
    const allocs = links.map((l) => linkAmount(l, payment));
    const totalAlloc = allocs.reduce((a, b) => a + b, 0);

    if (newAmount < totalAlloc - 0.001) {
      let shortfall = Number((totalAlloc - newAmount).toFixed(2));
      for (let i = 0; i < links.length && shortfall > 0; i++) {
        const cut = Math.min(shortfall, allocs[i]);
        await setLinkAllocation(
          tx,
          links[i].kind,
          links[i],
          Number((allocs[i] - cut).toFixed(2)),
        );
        await moveDocumentPaid(tx, links[i].kind, links[i].docId, -cut);
        shortfall = Number((shortfall - cut).toFixed(2));
      }
    }
  }

  /**
   * More money on an existing payment pays the bills it is already on first, then the party's
   * oldest open bills. The rest stays unallocated (credit).
   */
  private async allocateIncrease(
    tx: any,
    payment: any,
    oldAmount: number,
    increase: number,
  ) {
    let left = money(increase);
    for (const l of await this.linksOf(tx, payment.id)) {
      const doc = await ledgerSide(tx, l.kind).doc.findUnique({
        where: { id: l.docId },
      });
      const add = Math.max(0, Math.min(left, Number(doc?.due || 0)));
      // Also fixes the amount of a legacy link, which means "the whole payment"
      await setLinkAllocation(
        tx,
        l.kind,
        l,
        linkAmount(l, { amount: oldAmount }) + add,
      );
      await moveDocumentPaid(tx, l.kind, l.docId, add);
      left = money(left - add);
    }
    await this.allocate(tx, payment, left);
  }

  /** Allocate money of a receipt / supplier payment to the party's open bills, oldest first. */
  private async allocate(tx: any, payment: any, amount: number) {
    const type = normalizePaymentType(payment.type);
    if (payment.customerId && type === "receive")
      await allocateToOpenDocuments(
        tx,
        "sale",
        payment.customerId,
        payment.id,
        amount,
      );
    if (payment.supplierId && type === "pay")
      await allocateToOpenDocuments(
        tx,
        "purchase",
        payment.supplierId,
        payment.id,
        amount,
      );
  }

  // ---------------------------------------------------------------------------
  // Bank / cash account (audit PAY-07)
  // ---------------------------------------------------------------------------

  private bankEffect(type: string | null | undefined, amount: number) {
    return normalizePaymentType(type) === "receive" ? amount : -amount;
  }

  private async requireBankAccount(tx: any, id: any): Promise<number | null> {
    if (id === undefined || id === null || id === "" || !(Number(id) > 0))
      return null;
    const acc = await tx.bankAccount.findUnique({ where: { id: Number(id) } });
    if (!acc || acc.deletedAt)
      throw new BadRequestException(`Bank account ${id} not found`);
    return acc.id;
  }

  private async requireParty(
    tx: any,
    kind: "customer" | "supplier",
    id: any,
  ): Promise<number | null> {
    if (id === undefined || id === null || !(Number(id) > 0)) return null;
    const row =
      kind === "customer"
        ? await tx.customer.findUnique({ where: { id: Number(id) } })
        : await tx.supplier.findUnique({ where: { id: Number(id) } });
    if (!row || row.deletedAt)
      throw new BadRequestException(
        `${kind === "customer" ? "Customer" : "Supplier"} ${id} not found`,
      );
    return row.id;
  }

  private mapPayment(payment: any) {
    if (!payment) return payment;
    const numId = Number(payment.id);
    return {
      ...payment,
      id: numId,
      backendId: numId,
      amount: Number(payment.amount),
      method: payment.paymentMethod,
      reference: payment.referenceNumber,
    };
  }

  // ---------------------------------------------------------------------------
  // CRUD
  // ---------------------------------------------------------------------------

  async create(createPaymentDto: CreatePaymentDto) {
    const {
      amount,
      paymentMethod,
      method,
      referenceNumber,
      reference,
      type,
      notes,
      customerId,
      supplierId,
      paymentDate,
      bankAccountId,
      clientRequestId,
    } = createPaymentDto as any;

    if (!(Number(amount) > 0))
      throw new BadRequestException("amount must be greater than zero");
    const resolvedMethod = normalizePaymentMethod(paymentMethod || method);
    const resolvedType = normalizePaymentType(type);
    const resolvedRef = referenceNumber || reference || null;
    const date = paymentDate ? new Date(paymentDate) : new Date();

    // Idempotency (audit MOB-06)
    if (clientRequestId) {
      const already = await this.prisma.payment.findFirst({
        where: { clientRequestId, deletedAt: null },
        include: { customer: true, supplier: true },
      });
      if (already) return this.mapPayment(already);
    }

    try {
      return await this.prisma.$transaction(async (tx) => {
        await lockParties(tx, "sale", [customerId]);
        await lockParties(tx, "purchase", [supplierId]);
        await assertYearOpen(tx, date);
        const resolvedCustomerId = await this.requireParty(
          tx,
          "customer",
          customerId,
        );
        const resolvedSupplierId = await this.requireParty(
          tx,
          "supplier",
          supplierId,
        );
        const resolvedBankId =
          (await this.requireBankAccount(tx, bankAccountId)) ??
          (await accountForMethod(tx, resolvedMethod));

        const created = await tx.payment.create({
          data: {
            amount: Number(amount),
            paymentMethod: resolvedMethod,
            referenceNumber: resolvedRef,
            type: resolvedType,
            notes: notes || null,
            customerId: resolvedCustomerId,
            supplierId: resolvedSupplierId,
            bankAccountId: resolvedBankId,
            clientRequestId: clientRequestId || null,
            paymentDate: date,
          },
          include: { customer: true, supplier: true },
        });

        await moveAccount(
          tx,
          resolvedBankId,
          this.bankEffect(resolvedType, Number(amount)),
        );

        await this.allocate(
          tx,
          {
            id: created.id,
            type: resolvedType,
            customerId: resolvedCustomerId,
            supplierId: resolvedSupplierId,
          },
          Number(amount),
        );

        if (resolvedCustomerId)
          await recalculateCustomerBalance(tx, resolvedCustomerId);
        if (resolvedSupplierId)
          await recalculateSupplierBalance(tx, resolvedSupplierId);

        return this.mapPayment(created);
      });
    } catch (err: any) {
      if (clientRequestId && err?.code === "P2002") {
        const winner = await this.prisma.payment.findFirst({
          where: { clientRequestId, deletedAt: null },
          include: { customer: true, supplier: true },
        });
        if (winner) return this.mapPayment(winner);
      }
      throw err;
    }
  }

  async findAll(query: QueryPaymentsDto = {}) {
    const where: any = { deletedAt: null };
    if (query.customerId) where.customerId = Number(query.customerId);
    if (query.supplierId) where.supplierId = Number(query.supplierId);

    // Same whole-day range rule as the reports module
    const paymentDate: { gte?: Date; lte?: Date } = {};
    if (query.startDate) {
      const s = new Date(query.startDate);
      if (isNaN(s.getTime()))
        throw new BadRequestException("Invalid startDate");
      s.setHours(0, 0, 0, 0);
      paymentDate.gte = s;
    }
    if (query.endDate) {
      const e = new Date(query.endDate);
      if (isNaN(e.getTime())) throw new BadRequestException("Invalid endDate");
      e.setHours(23, 59, 59, 999);
      paymentDate.lte = e;
    }
    if (paymentDate.gte || paymentDate.lte) where.paymentDate = paymentDate;

    const items = await this.prisma.payment.findMany({
      where,
      include: {
        customer: true,
        supplier: true,
      },
      orderBy: { id: "desc" },
    });
    return items.map((item) => this.mapPayment(item));
  }

  async findOne(id: bigint | number) {
    const item = await this.prisma.payment.findFirst({
      where: { id: BigInt(id), deletedAt: null },
      include: {
        customer: true,
        supplier: true,
      },
    });

    if (!item) {
      throw new NotFoundException(`Payment with ID ${id} not found`);
    }

    return this.mapPayment(item);
  }

  async update(id: bigint | number, updatePaymentDto: UpdatePaymentDto) {
    const before = await this.findOne(id);

    const data: any = { ...updatePaymentDto };
    if (data.method && !data.paymentMethod) data.paymentMethod = data.method;
    delete data.method;
    if (data.reference && !data.referenceNumber)
      data.referenceNumber = data.reference;
    delete data.reference;
    delete data.id;
    delete data.backendId;
    delete data.syncStatus;
    delete data._clientTempId;
    delete data.clientRequestId;
    delete data.createdAt;
    delete data.updatedAt;

    if (data.paymentMethod !== undefined)
      data.paymentMethod = normalizePaymentMethod(data.paymentMethod);
    if (data.type !== undefined) data.type = normalizePaymentType(data.type);
    if (data.paymentDate) data.paymentDate = new Date(data.paymentDate);
    if (data.amount !== undefined) {
      data.amount = Number(data.amount);
      if (!(data.amount > 0)) {
        throw new BadRequestException(
          "Payment amount must be greater than zero",
        );
      }
    }

    return this.prisma.$transaction(async (tx) => {
      await lockParties(tx, "sale", [before.customerId, data.customerId]);
      await lockParties(tx, "purchase", [before.supplierId, data.supplierId]);
      await assertYearOpen(tx, before.paymentDate, data.paymentDate);
      if (data.customerId !== undefined)
        data.customerId = await this.requireParty(
          tx,
          "customer",
          data.customerId,
        );
      if (data.supplierId !== undefined)
        data.supplierId = await this.requireParty(
          tx,
          "supplier",
          data.supplierId,
        );
      if (data.bankAccountId !== undefined)
        data.bankAccountId = await this.requireBankAccount(
          tx,
          data.bankAccountId,
        );
      else if (
        (before as any).bankAccountId &&
        data.paymentMethod !== undefined &&
        data.paymentMethod !== before.paymentMethod
      )
        data.bankAccountId = await accountForMethod(tx, data.paymentMethod);

      const updated = await tx.payment.update({
        where: { id: BigInt(id) },
        data: {
          ...data,
          version: { increment: 1 },
        },
        include: {
          customer: true,
          supplier: true,
        },
      });

      const oldAmount = Number(before.amount || 0);
      const newAmount = data.amount ?? oldAmount;
      const moved =
        (data.customerId !== undefined &&
          data.customerId !== (before.customerId ?? null)) ||
        (data.supplierId !== undefined &&
          data.supplierId !== (before.supplierId ?? null)) ||
        (data.type !== undefined &&
          data.type !== normalizePaymentType(before.type));
      if (moved) {
        // Another party or direction: it stops paying the old bills and pays the new party's
        await this.adjustLinkedDocuments(tx, BigInt(id), oldAmount, 0);
        await this.allocate(tx, updated, newAmount);
      } else if (newAmount > oldAmount) {
        await this.allocateIncrease(
          tx,
          updated,
          oldAmount,
          newAmount - oldAmount,
        );
      } else if (newAmount < oldAmount) {
        await this.adjustLinkedDocuments(tx, BigInt(id), oldAmount, newAmount);
      }

      // Bank: undo the old effect, apply the new one
      await moveAccount(
        tx,
        (before as any).bankAccountId,
        -this.bankEffect(before.type, Number(before.amount || 0)),
        before.createdAt,
      );
      await moveAccount(
        tx,
        updated.bankAccountId,
        this.bankEffect(updated.type, Number(updated.amount || 0)),
        before.createdAt,
      );

      const customerIds = new Set<number>();
      const supplierIds = new Set<number>();
      if (updated.customerId) customerIds.add(updated.customerId);
      if (before.customerId) customerIds.add(before.customerId);
      if (updated.supplierId) supplierIds.add(updated.supplierId);
      if (before.supplierId) supplierIds.add(before.supplierId);
      for (const cid of customerIds) await recalculateCustomerBalance(tx, cid);
      for (const sid of supplierIds) await recalculateSupplierBalance(tx, sid);

      return this.mapPayment(updated);
    });
  }

  async remove(id: bigint | number) {
    const payment = await this.findOne(id);
    return this.prisma.$transaction(async (tx) => {
      await lockParties(tx, "sale", [payment.customerId]);
      await lockParties(tx, "purchase", [payment.supplierId]);
      // Claim the row so a double delete cannot reverse the invoices twice
      const claimed = await tx.payment.updateMany({
        where: { id: BigInt(id), deletedAt: null },
        data: { deletedAt: new Date() },
      });
      if (!claimed || claimed.count !== 1)
        throw new NotFoundException(`Payment with ID ${id} not found`);
      await assertYearOpen(tx, payment.paymentDate);

      // The invoices this payment was paying are no longer paid by it
      await this.adjustLinkedDocuments(
        tx,
        BigInt(id),
        Number(payment.amount || 0),
        0,
      );
      await moveAccount(
        tx,
        (payment as any).bankAccountId,
        -this.bankEffect(payment.type, Number(payment.amount || 0)),
        payment.createdAt,
      );

      if (payment.customerId) {
        await recalculateCustomerBalance(tx, payment.customerId);
      }
      if (payment.supplierId) {
        await recalculateSupplierBalance(tx, payment.supplierId);
      }
      return { ...payment, deletedAt: new Date() };
    });
  }
}
