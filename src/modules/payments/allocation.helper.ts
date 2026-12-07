/**
 * Payment allocation helpers (audit PAY-01).
 *
 * A payment is never split or edited to allocate it. Each SalePayment / PurchasePayment link
 * records `allocatedAmount` (the part of the payment applied to that document). Legacy links
 * have allocatedAmount = null, meaning the whole payment.
 */

export type PartyKind = "sale" | "purchase";

export const linkAmount = (link: any, payment?: any): number =>
  link?.allocatedAmount !== undefined && link?.allocatedAmount !== null
    ? Number(link.allocatedAmount)
    : Number((payment ?? link?.payment)?.amount || 0);

/** Unallocated part of a payment, given its active links. */
export function unallocatedAmount(payment: any, links: any[]): number {
  const used = (links || []).reduce((s, l) => s + linkAmount(l, payment), 0);
  return Math.max(0, Number((Number(payment.amount || 0) - used).toFixed(2)));
}

/**
 * Apply up to `amount` of the party's unallocated advance payments to a document, oldest first.
 * Balance-adjustment rows are not cash and are never used as an advance.
 * Returns the amount actually applied.
 */
export async function applyAdvance(
  tx: any,
  kind: PartyKind,
  partyId: number,
  documentId: bigint,
  amount: number,
): Promise<number> {
  if (!(amount > 0)) return 0;
  const isSale = kind === "sale";
  const payments = await tx.payment.findMany({
    where: {
      ...(isSale ? { customerId: partyId } : { supplierId: partyId }),
      deletedAt: null,
      type: { in: isSale ? ["receive", "received"] : ["pay", "paid"] },
      NOT: { paymentMethod: "adjustment" },
    },
    include: isSale
      ? { salePayments: { where: { deletedAt: null } } }
      : { purchasePayments: { where: { deletedAt: null } } },
    orderBy: { id: "asc" },
  });

  let left = Number(amount.toFixed(2));
  for (const p of payments) {
    if (left <= 0) break;
    const links = isSale ? p.salePayments : p.purchasePayments;
    const free = unallocatedAmount(p, links);
    if (free <= 0) continue;
    const alloc = Math.min(free, left);
    if (isSale) {
      await tx.salePayment.create({
        data: { saleId: documentId, paymentId: p.id, allocatedAmount: alloc },
      });
    } else {
      await tx.purchasePayment.create({
        data: {
          purchaseId: documentId,
          paymentId: p.id,
          allocatedAmount: alloc,
        },
      });
    }
    left = Number((left - alloc).toFixed(2));
  }
  return Number((amount - left).toFixed(2));
}
