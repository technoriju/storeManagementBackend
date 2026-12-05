import { Injectable, NotFoundException, BadRequestException, Logger } from "@nestjs/common";
import { PrismaService } from "../../infrastructure/data-access/prisma/prisma.service";
import { CreatePaymentDto } from "./dto/create-payment.dto";
import { UpdatePaymentDto } from "./dto/update-payment.dto";
import { recalculateCustomerBalance } from "../customers/customers.service";
import { recalculateSupplierBalance } from "../suppliers/suppliers.service";

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Keep the invoice (sale/purchase) in step with a payment that was edited or deleted.
   * The payment contributed `oldAmount`; it now contributes `newAmount` (0 when deleted).
   * Only applied when the payment is linked to exactly one document - a payment spread over several
   * documents has no stored per-document amount, so it is left untouched (and logged) rather than guessed.
   */
  private async adjustLinkedDocuments(tx: any, paymentId: bigint, oldAmount: number, newAmount: number) {
    const delta = Number((newAmount - oldAmount).toFixed(2));
    if (!delta) return;

    const saleLinks = await tx.salePayment.findMany({ where: { paymentId, deletedAt: null } });
    const purchaseLinks = await tx.purchasePayment.findMany({ where: { paymentId, deletedAt: null } });
    if (saleLinks.length + purchaseLinks.length > 1) {
      this.logger.warn(`Payment ${paymentId} is linked to several documents; invoice paid/due not auto-adjusted`);
      return;
    }

    const statusFor = (paid: number, due: number, effectiveTotal: number) =>
      due === 0 && (paid > 0 || effectiveTotal === 0) ? "Paid" : paid > 0 ? "Partial" : "Unpaid";

    if (saleLinks.length === 1) {
      const sale = await tx.sale.findUnique({ where: { id: saleLinks[0].saleId } });
      if (sale) {
        const returns = await tx.saleReturn.findMany({ where: { saleId: sale.id, deletedAt: null }, select: { totalAmount: true } });
        const returned = returns.reduce((a: number, r: any) => a + Number(r.totalAmount || 0), 0);
        const paid = Math.max(0, Number((Number(sale.paid || 0) + delta).toFixed(2)));
        const effective = Math.max(0, Number(sale.grandTotal || 0) - returned);
        const due = Math.max(0, Number((effective - paid).toFixed(2)));
        await tx.sale.update({ where: { id: sale.id }, data: { paid, due, paymentStatus: statusFor(paid, due, effective) } });
      }
    }
    if (purchaseLinks.length === 1) {
      const purchase = await tx.purchase.findUnique({ where: { id: purchaseLinks[0].purchaseId } });
      if (purchase) {
        const returns = await tx.purchaseReturn.findMany({ where: { purchaseId: purchase.id, deletedAt: null }, select: { totalAmount: true } });
        const returned = returns.reduce((a: number, r: any) => a + Number(r.totalAmount || 0), 0);
        const paid = Math.max(0, Number((Number(purchase.paid || 0) + delta).toFixed(2)));
        const effective = Math.max(0, Number(purchase.grandTotal || 0) - returned);
        const due = Math.max(0, Number((effective - paid).toFixed(2)));
        await tx.purchase.update({ where: { id: purchase.id }, data: { paid, due, paymentStatus: statusFor(paid, due, effective) } });
      }
    }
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
    } = createPaymentDto;

    const resolvedMethod = (paymentMethod || method || "cash").toLowerCase();
    const resolvedRef = referenceNumber || reference || null;
    const resolvedType = type || "receive";
    const date = paymentDate ? new Date(paymentDate) : new Date();

    return this.prisma.$transaction(async (tx) => {
      // 1. Resolve customer / supplier foreign keys safely
      let resolvedCustomerId: number | null = null;
      if (customerId && Number(customerId) > 0) {
        const cust = await tx.customer.findUnique({
          where: { id: Number(customerId) },
        });
        if (cust) resolvedCustomerId = cust.id;
      }

      let resolvedSupplierId: number | null = null;
      if (supplierId && Number(supplierId) > 0) {
        const supp = await tx.supplier.findUnique({
          where: { id: Number(supplierId) },
        });
        if (supp) resolvedSupplierId = supp.id;
      }

      // 2. Create payment record
      const created = await tx.payment.create({
        data: {
          amount,
          paymentMethod: resolvedMethod,
          referenceNumber: resolvedRef,
          type: resolvedType,
          notes: notes || null,
          customerId: resolvedCustomerId,
          supplierId: resolvedSupplierId,
          paymentDate: date,
        },
        include: {
          customer: true,
          supplier: true,
        },
      });

      // 3. Auto-allocate received payment towards customer's unpaid sales (oldest first)
      if (resolvedCustomerId && (resolvedType === "receive" || resolvedType === "received")) {
        const unpaidSales = await tx.sale.findMany({
          where: {
            customerId: resolvedCustomerId,
            deletedAt: null,
            NOT: { status: { in: ["cancelled", "CANCELLED"] } },
            due: { gt: 0 },
          },
          orderBy: { id: "asc" },
        });

        let remaining = Number(amount);
        let firstSale = true;

        for (const sale of unpaidSales) {
          if (remaining <= 0) break;
          const sDue = Number(sale.due || 0);
          const sPaid = Number(sale.paid || 0);
          if (sDue <= 0) continue;

          const alloc = Math.min(sDue, remaining);
          const newPaid = Number((sPaid + alloc).toFixed(2));
          const newDue = Number((sDue - alloc).toFixed(2));
          const newStatus = newDue === 0 ? "Paid" : "Partial";

          await tx.sale.update({
            where: { id: sale.id },
            data: {
              paid: newPaid,
              due: newDue,
              paymentStatus: newStatus,
            },
          });

          if (firstSale) {
            await tx.payment.update({
              where: { id: created.id },
              data: { amount: alloc },
            });
            await tx.salePayment.create({
              data: {
                saleId: sale.id,
                paymentId: created.id,
              },
            });
            firstSale = false;
          } else {
            const nextPayment = await tx.payment.create({
              data: {
                paymentDate: date,
                amount: alloc,
                paymentMethod: resolvedMethod,
                referenceNumber: resolvedRef,
                type: resolvedType,
                notes: notes || null,
                customerId: resolvedCustomerId,
              },
            });
            await tx.salePayment.create({
              data: {
                saleId: sale.id,
                paymentId: nextPayment.id,
              },
            });
          }

          remaining = Number((remaining - alloc).toFixed(2));
        }

        // If unpaid sales were satisfied and remaining > 0, create unallocated payment for advance
        if (remaining > 0 && !firstSale) {
          await tx.payment.create({
            data: {
              paymentDate: date,
              amount: remaining,
              paymentMethod: resolvedMethod,
              referenceNumber: resolvedRef,
              type: resolvedType,
              notes: notes ? `${notes} (Advance Credit)` : "Advance Credit",
              customerId: resolvedCustomerId,
            },
          });
        }
      }

      // Update customer outstandingBalance directly in DB transaction using ledger recalculation
      if (resolvedCustomerId) {
        await recalculateCustomerBalance(tx, resolvedCustomerId);
      }

      // 4. Auto-allocate payment towards supplier's unpaid purchases (oldest first)
      if (resolvedSupplierId && (resolvedType === "pay" || resolvedType === "paid")) {
        const unpaidPurchases = await tx.purchase.findMany({
          where: {
            supplierId: resolvedSupplierId,
            deletedAt: null,
            NOT: { status: { in: ["cancelled", "CANCELLED"] } },
            due: { gt: 0 },
          },
          orderBy: { id: "asc" },
        });

        let remaining = Number(amount);
        let firstPur = true;

        for (const pur of unpaidPurchases) {
          if (remaining <= 0) break;
          const pDue = Number(pur.due || 0);
          const pPaid = Number(pur.paid || 0);
          if (pDue <= 0) continue;

          const alloc = Math.min(pDue, remaining);
          const newPaid = Number((pPaid + alloc).toFixed(2));
          const newDue = Number((pDue - alloc).toFixed(2));
          const newStatus = newDue === 0 ? "Paid" : "Partial";

          await tx.purchase.update({
            where: { id: pur.id },
            data: {
              paid: newPaid,
              due: newDue,
              paymentStatus: newStatus,
            },
          });

          if (firstPur) {
            await tx.payment.update({
              where: { id: created.id },
              data: { amount: alloc },
            });
            await tx.purchasePayment.create({
              data: {
                purchaseId: pur.id,
                paymentId: created.id,
              },
            });
            firstPur = false;
          } else {
            const nextPayment = await tx.payment.create({
              data: {
                paymentDate: date,
                amount: alloc,
                paymentMethod: resolvedMethod,
                referenceNumber: resolvedRef,
                type: resolvedType,
                notes: notes || null,
                supplierId: resolvedSupplierId,
              },
            });
            await tx.purchasePayment.create({
              data: {
                purchaseId: pur.id,
                paymentId: nextPayment.id,
              },
            });
          }

          remaining = Number((remaining - alloc).toFixed(2));
        }

        // If unpaid purchases were satisfied and remaining > 0, create unallocated payment for advance
        if (remaining > 0 && !firstPur) {
          await tx.payment.create({
            data: {
              paymentDate: date,
              amount: remaining,
              paymentMethod: resolvedMethod,
              referenceNumber: resolvedRef,
              type: resolvedType,
              notes: notes ? `${notes} (Advance Paid)` : "Advance Paid",
              supplierId: resolvedSupplierId,
            },
          });
        }
      }

      // Update supplier outstandingBalance directly in DB transaction using ledger recalculation
      if (resolvedSupplierId) {
        await recalculateSupplierBalance(tx, resolvedSupplierId);
      }

      return this.mapPayment(created);
    });
  }

  async sync(payloads: any[]) {
    if (!Array.isArray(payloads)) {
      throw new BadRequestException("Payload must be an array of payments");
    }
    const results = [];
    for (const payload of payloads) {
      const { id, backendId, ...data } = payload || {};
      // Same rules as POST /payments: this endpoint used to bypass DTO validation completely
      if (!(Number(data.amount) > 0)) {
        this.logger.warn(`sync: skipped payment ${id ?? "(no id)"} with invalid amount ${data.amount}`);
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
              this.logger.error(`sync: create failed for payment ${id}: ${createError?.message}`);
            }
          } else {
            this.logger.error(`sync: update failed for payment ${targetId}: ${(error as any)?.message}`);
          }
        }
      } else {
        try {
          const created = await this.create(data);
          results.push({ ...created, _clientTempId: id });
        } catch (error: any) {
          this.logger.error(`sync: create failed for payment ${id}: ${error?.message}`);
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
    if (data.method && !data.paymentMethod) {
      data.paymentMethod = data.method.toLowerCase();
      delete data.method;
    }
    if (data.reference && !data.referenceNumber) {
      data.referenceNumber = data.reference;
      delete data.reference;
    }
    delete data.id;
    delete data.backendId;
    delete data.syncStatus;
    delete data._clientTempId;

    if (data.paymentDate) {
      data.paymentDate = new Date(data.paymentDate);
    }
    if (data.amount !== undefined) {
      data.amount = Number(data.amount);
      if (!(data.amount > 0)) {
        throw new BadRequestException("Payment amount must be greater than zero");
      }
    }
    if (data.customerId !== undefined) {
      data.customerId = data.customerId && Number(data.customerId) > 0 ? Number(data.customerId) : null;
    }
    if (data.supplierId !== undefined) {
      data.supplierId = data.supplierId && Number(data.supplierId) > 0 ? Number(data.supplierId) : null;
    }

    return this.prisma.$transaction(async (tx) => {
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
        await this.adjustLinkedDocuments(tx, BigInt(id), Number(before.amount || 0), Number(data.amount));
      }

      // Recalculate the new party AND the previous one when the payment was re-assigned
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
      const result = await tx.payment.update({
        where: { id: BigInt(id) },
        data: { deletedAt: new Date() },
      });
      // The invoice this receipt was paying is no longer paid by it
      await this.adjustLinkedDocuments(tx, BigInt(id), Number(payment.amount || 0), 0);
      if (payment.customerId) {
        await recalculateCustomerBalance(tx, payment.customerId);
      }
      if (payment.supplierId) {
        await recalculateSupplierBalance(tx, payment.supplierId);
      }
      return result;
    });
  }
}
