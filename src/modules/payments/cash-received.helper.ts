import {
  isAdjustment,
  ledgerSide,
  money,
  PartyKind,
} from "./allocation.helper";

/**
 * A supplier can use a bill number again in the next financial year. A payment that does not name
 * its bill belongs to the first one (same rule as ownBillPayments).
 */
async function firstWithNumber(
  prisma: any,
  kind: PartyKind,
  payments: any[],
): Promise<(doc: any) => boolean> {
  const numbers = [
    ...new Set(
      payments.filter((p) => !p.purchaseId).map((p) => p.referenceNumber),
    ),
  ];
  if (kind === "sale" || numbers.length === 0) return () => true;
  const bills: any[] =
    (await prisma.purchase?.findMany?.({
      where: { invoiceNumber: { in: numbers }, deletedAt: null },
      select: { id: true, supplierId: true, invoiceNumber: true },
    })) || [];
  return (doc) =>
    !bills.some(
      (b) =>
        b.id < doc.id &&
        b.supplierId === doc.supplierId &&
        b.invoiceNumber === doc.invoiceNumber,
    );
}

/**
 * Adds `cashReceived` to sales / purchases before they are returned: the money taken with the
 * bill itself (payments whose reference is the bill number). It can be more than `paid` when the
 * same money also paid older bills, and less when an advance or a later receipt paid the bill.
 */
export async function attachCashReceived(
  prisma: any,
  kind: PartyKind,
  docs: any[],
): Promise<void> {
  if (docs.length === 0 || !prisma.payment?.findMany) return;
  const side = ledgerSide(prisma, kind);
  const rows: any[] =
    (await prisma.payment.findMany({
      where: {
        referenceNumber: { in: docs.map((d) => String(d.invoiceNumber)) },
        type: { in: side.moneyTypes },
        deletedAt: null,
      },
      select: {
        id: true,
        amount: true,
        referenceNumber: true,
        paymentMethod: true,
        customerId: true,
        supplierId: true,
        ...(kind === "purchase" && { purchaseId: true }),
      },
    })) || [];
  const isFirst = await firstWithNumber(prisma, kind, rows);
  const byReference = new Map<string, any[]>();
  for (const p of rows) {
    if (isAdjustment(p)) continue;
    const list = byReference.get(p.referenceNumber) || [];
    list.push(p);
    byReference.set(p.referenceNumber, list);
  }
  for (const d of docs) {
    const party = d[side.partyKey];
    const linked = new Set(
      (d.payments || [])
        .filter((l: any) => !l.deletedAt)
        .map((l: any) => String(l.paymentId)),
    );
    d.cashReceived = money(
      (byReference.get(String(d.invoiceNumber)) || [])
        .filter((p) =>
          party ? p[side.partyKey] === party : linked.has(String(p.id)),
        )
        .filter((p) => (p.purchaseId ? p.purchaseId === d.id : isFirst(d)))
        .reduce((s, p) => s + Number(p.amount || 0), 0),
    );
  }
}
