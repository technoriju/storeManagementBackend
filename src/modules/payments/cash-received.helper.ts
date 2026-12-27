import {
  isAdjustment,
  ledgerSide,
  money,
  PartyKind,
} from "./allocation.helper";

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
      },
    })) || [];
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
        .reduce((s, p) => s + Number(p.amount || 0), 0),
    );
  }
}
