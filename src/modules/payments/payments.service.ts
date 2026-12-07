import {
  Injectable,
  NotFoundException,
  BadRequestException,
  Logger,
} from "@nestjs/common";
import { PrismaService } from "../../infrastructure/data-access/prisma/prisma.service";
import { CreatePaymentDto } from "./dto/create-payment.dto";
import { UpdatePaymentDto } from "./dto/update-payment.dto";
import { recalculateCustomerBalance } from "../customers/customers.service";
import { recalculateSupplierBalance } from "../suppliers/suppliers.service";
import { POSTED_STATUS_VALUES } from "../inventory/stock-ledger.helper";
import { derivePaymentState } from "../../common/money/document-totals";
import { linkAmount } from "./allocation.helper";
import { normalizePaymentMethod, normalizePaymentType } from "./payment-types";

type DocKind = "sale" | "purchase";

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(private readonly prisma: PrismaService) {}

  // ---------------------------------------------------------------------------
  // Invoice helpers
  // ---------------------------------------------------------------------------

  /** Re-derive due / status of a sale or purchase after its paid amount moved by `delta`. */
  private async moveDocumentPaid(
    tx: any,
    kind: DocKind,
    docId: bigint,
    delta: number,
  ) {
    if (!delta) return;
    const model = kind === "sale" ? tx.sale : tx.purchase;
    const returnModel = kind === "sale" ? tx.saleReturn : tx.purchaseReturn;
    const doc = await model.findUnique({ where: { id: docId } });
    if (!doc) return;
    const returns = returnModel?.findMany
      ? await returnModel.findMany({
          where:
            kind === "sale"
              ? { saleId: docId, deletedAt: null }
              : { purchaseId: docId, deletedAt: null },
          select: { totalAmount: true },
        })
      : [];
    const returned = (returns || []).reduce(
      (a: number, r: any) => a + Number(r.totalAmount || 0),
      0,
    );
    const paid = Math.max(
      0,
      Number((Number(doc.paid || 0) + delta).toFixed(2)),
    );
    await model.update({
      where: { id: docId },
      data: {
        paid,
        ...derivePaymentState(Number(doc.grandTotal || 0), paid, returned),
      },
    });
  }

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
        kind: "sale" as DocKind,
        docId: l.saleId,
      })),
      ...purchase.map((l: any) => ({
        ...l,
        kind: "purchase" as DocKind,
        docId: l.purchaseId,
      })),
    ];
  }

  private async setLinkAllocation(tx: any, link: any, amount: number) {
    const model = link.kind === "sale" ? tx.salePayment : tx.purchasePayment;
    if (amount <= 0) {
      await model.update({
        where: { id: link.id },
        data: { deletedAt: new Date() },
      });
    } else {
      await model.update({
        where: { id: link.id },
        data: { allocatedAmount: amount },
      });
    }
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
        await this.setLinkAllocation(
          tx,
          links[i],
          Number((allocs[i] - cut).toFixed(2)),
        );
        await this.moveDocumentPaid(tx, links[i].kind, links[i].docId, -cut);
        shortfall = Number((shortfall - cut).toFixed(2));
      }
    } else if (
      newAmount > oldAmount &&
      links.length === 1 &&
      (links[0].allocatedAmount === null ||
        links[0].allocatedAmount === undefined)
    ) {
      // Legacy single link meaning "the whole payment pays this invoice": keep that meaning
      const delta = Number((newAmount - oldAmount).toFixed(2));
      await this.setLinkAllocation(tx, links[0], newAmount);
      await this.moveDocumentPaid(tx, links[0].kind, links[0].docId, delta);
    }
    // A larger payment with explicit allocations: the extra stays unallocated (customer credit)
  }

  /**
   * Allocate a new payment to the party's unpaid POSTED invoices, oldest first (audit PAY-03).
   * The invoice row is updated atomically (`due >= alloc` guard) so two payments arriving at the
   * same time cannot both take the same due. The payment row itself is never modified.
   */
  private async allocate(
    tx: any,
    kind: DocKind,
    partyId: number,
    paymentId: bigint,
    amount: number,
  ) {
    const model = kind === "sale" ? tx.sale : tx.purchase;
    const docs = await model.findMany({
      where: {
        ...(kind === "sale"
          ? { customerId: partyId }
          : { supplierId: partyId }),
        deletedAt: null,
        status: { in: POSTED_STATUS_VALUES },
        due: { gt: 0 },
      },
      orderBy: [{ id: "asc" }],
    });

    let remaining = Number(Number(amount).toFixed(2));
    for (const d of docs) {
      if (remaining <= 0) break;
      for (let attempt = 0; attempt < 2; attempt++) {
        const fresh =
          attempt === 0 ? d : await model.findUnique({ where: { id: d.id } });
        const due = Number(fresh?.due || 0);
        if (due <= 0) break;
        const alloc = Math.min(due, remaining);
        const res = await model.updateMany({
          where: { id: d.id, due: { gte: alloc } },
          data: { paid: { increment: alloc }, due: { decrement: alloc } },
        });
        if (res.count === 1) {
          const after = await model.findUnique({ where: { id: d.id } });
          const paidNow = Number(after?.paid || 0);
          const dueNow = Number(after?.due || 0);
          await model.update({
            where: { id: d.id },
            data: {
              paymentStatus:
                dueNow <= 0 ? "Paid" : paidNow > 0 ? "Partial" : "Unpaid",
            },
          });
          if (kind === "sale") {
            await tx.salePayment.create({
              data: { saleId: d.id, paymentId, allocatedAmount: alloc },
            });
          } else {
            await tx.purchasePayment.create({
              data: { purchaseId: d.id, paymentId, allocatedAmount: alloc },
            });
          }
          remaining = Number((remaining - alloc).toFixed(2));
          break;
        }
      }
    }
    // Anything left stays unallocated on the same payment = advance / credit
  }

  // ---------------------------------------------------------------------------
  // Bank / cash account (audit PAY-07)
  // ---------------------------------------------------------------------------

  private bankEffect(type: string | null | undefined, amount: number) {
    return normalizePaymentType(type) === "receive" ? amount : -amount;
  }

  private async moveBank(
    tx: any,
    bankAccountId: number | null | undefined,
    delta: number,
  ) {
    if (!bankAccountId || !delta) return;
    await tx.bankAccount.update({
      where: { id: bankAccountId },
      data: {
        currentBalance: { increment: Number(delta.toFixed(2)) },
        version: { increment: 1 },
      },
    });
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
        const resolvedBankId = await this.requireBankAccount(tx, bankAccountId);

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

        await this.moveBank(
          tx,
          resolvedBankId,
          this.bankEffect(resolvedType, Number(amount)),
        );

        if (resolvedCustomerId && resolvedType === "receive") {
          await this.allocate(
            tx,
            "sale",
            resolvedCustomerId,
            created.id,
            Number(amount),
          );
        }
        if (resolvedSupplierId && resolvedType === "pay") {
          await this.allocate(
            tx,
            "purchase",
            resolvedSupplierId,
            created.id,
            Number(amount),
          );
        }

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

  async sync(payloads: any[]) {
    if (!Array.isArray(payloads)) {
      throw new BadRequestException("Payload must be an array of payments");
    }
    const results = [];
    for (const payload of payloads) {
      const { id, backendId, ...data } = payload || {};
      if (!(Number(data.amount) > 0)) {
        this.logger.warn(
          `sync: skipped payment ${id ?? "(no id)"} with invalid amount ${data.amount}`,
        );
        continue;
      }
      const targetId = backendId || (id && Number(id) > 0 ? Number(id) : null);
      if (targetId) {
        try {
          const updated = await this.update(BigInt(targetId), data);
          results.push(updated);
        } catch (error) {
          if (error instanceof NotFoundException) {
            try {
              const created = await this.create(data);
              results.push({ ...created, _clientTempId: id });
            } catch (createError: any) {
              this.logger.error(
                `sync: create failed for payment ${id}: ${createError?.message}`,
              );
            }
          } else {
            this.logger.error(
              `sync: update failed for payment ${targetId}: ${(error as any)?.message}`,
            );
          }
        }
      } else {
        try {
          const created = await this.create(data);
          results.push({ ...created, _clientTempId: id });
        } catch (error: any) {
          this.logger.error(
            `sync: create failed for payment ${id}: ${error?.message}`,
          );
        }
      }
    }
    return results;
  }

  async findAll() {
    const items = await this.prisma.payment.findMany({
      where: { deletedAt: null },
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

      if (data.amount !== undefined) {
        await this.adjustLinkedDocuments(
          tx,
          BigInt(id),
          Number(before.amount || 0),
          Number(data.amount),
        );
      }

      // Bank: undo the old effect, apply the new one
      await this.moveBank(
        tx,
        (before as any).bankAccountId,
        -this.bankEffect(before.type, Number(before.amount || 0)),
      );
      await this.moveBank(
        tx,
        updated.bankAccountId,
        this.bankEffect(updated.type, Number(updated.amount || 0)),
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
      // Claim the row so a double delete cannot reverse the invoices twice
      const claimed = await tx.payment.updateMany({
        where: { id: BigInt(id), deletedAt: null },
        data: { deletedAt: new Date() },
      });
      if (!claimed || claimed.count !== 1)
        throw new NotFoundException(`Payment with ID ${id} not found`);

      // The invoices this payment was paying are no longer paid by it
      await this.adjustLinkedDocuments(
        tx,
        BigInt(id),
        Number(payment.amount || 0),
        0,
      );
      await this.moveBank(
        tx,
        (payment as any).bankAccountId,
        -this.bankEffect(payment.type, Number(payment.amount || 0)),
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
