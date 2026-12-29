import { derivePaymentState } from "../../common/money/document-totals";
import {
  isStockedStatus,
  POSTED_STATUS_VALUES,
} from "../inventory/stock-ledger.helper";

/**
 * Payment allocation helpers (audit PAY-01).
 *
 * A payment is never split or edited to allocate it. Each SalePayment / PurchasePayment link
 * records `allocatedAmount` (the part of the payment applied to that document). Legacy links
 * have allocatedAmount = null, meaning the whole payment.
 */

export type PartyKind = "sale" | "purchase";

export const money = (n: any): number => Number(Number(n || 0).toFixed(2));

/** Tables and column names of the two sides (customers' sales / suppliers' purchases). */
export const ledgerSide = (tx: any, kind: PartyKind) =>
  kind === "sale"
    ? {
        doc: tx.sale,
        link: tx.salePayment,
        returns: tx.saleReturn,
        docKey: "saleId",
        partyKey: "customerId",
        partyTable: "Customer",
        links: "salePayments",
        docRelation: "sale",
        moneyTypes: ["receive", "received"],
      }
    : {
        doc: tx.purchase,
        link: tx.purchasePayment,
        returns: tx.purchaseReturn,
        docKey: "purchaseId",
        partyKey: "supplierId",
        partyTable: "Supplier",
        links: "purchasePayments",
        docRelation: "purchase",
        moneyTypes: ["pay", "paid"],
      };

export const isAdjustment = (payment: any): boolean =>
  String(payment?.paymentMethod || "").toLowerCase() === "adjustment";

export const linkAmount = (link: any, payment?: any): number =>
  link?.allocatedAmount !== undefined && link?.allocatedAmount !== null
    ? Number(link.allocatedAmount)
    : Number((payment ?? link?.payment)?.amount || 0);

/** Unallocated part of a payment, given its active links. */
export function unallocatedAmount(payment: any, links: any[]): number {
  const used = (links || []).reduce((s, l) => s + linkAmount(l, payment), 0);
  return Math.max(0, money(Number(payment.amount || 0) - used));
}

/**
 * Lock the customers / suppliers whose money is about to move. Run it first in the transaction:
 * two bills or receipts of the same party then run one after the other, so they cannot both use
 * the same advance or pay the same due.
 */
export async function lockParties(
  tx: any,
  kind: PartyKind,
  ids: Array<number | null | undefined>,
) {
  if (typeof tx.$queryRawUnsafe !== "function") return;
  const table = ledgerSide(tx, kind).partyTable;
  const unique = [...new Set(ids.map(Number).filter((n) => n > 0))];
  for (const id of unique.sort((a, b) => a - b)) {
    await tx.$queryRawUnsafe(
      `SELECT id FROM \`${table}\` WHERE id = ? FOR UPDATE`,
      id,
    );
  }
}

/** Set how much of a payment a link applies to its document; zero removes the link. */
export async function setLinkAllocation(
  tx: any,
  kind: PartyKind,
  link: any,
  amount: number,
) {
  await ledgerSide(tx, kind).link.update({
    where: { id: link.id },
    data:
      amount > 0
        ? { allocatedAmount: money(amount) }
        : { deletedAt: new Date() },
  });
}

/** Re-derive due / status of a sale or purchase after its paid amount moved by `delta`. */
export async function moveDocumentPaid(
  tx: any,
  kind: PartyKind,
  docId: bigint,
  delta: number,
) {
  if (!delta) return;
  const { doc: model, returns: returnModel, docKey } = ledgerSide(tx, kind);
  const doc = await model.findUnique({ where: { id: docId } });
  if (!doc) return;
  const returns = returnModel?.findMany
    ? await returnModel.findMany({
        where: { [docKey]: docId, deletedAt: null },
        select: { totalAmount: true },
      })
    : [];
  const returned = (returns || []).reduce(
    (a: number, r: any) => a + Number(r.totalAmount || 0),
    0,
  );
  const paid = Math.max(0, money(Number(doc.paid || 0) + delta));
  await model.update({
    where: { id: docId },
    data: {
      paid,
      ...derivePaymentState(Number(doc.grandTotal || 0), paid, returned),
    },
  });
}

/**
 * Allocate money of one payment to the party's unpaid POSTED documents, oldest first
 * (audit PAY-03). The document row is updated atomically (`due >= alloc` guard) so two payments
 * arriving at the same time cannot both take the same due. The payment row is never modified.
 * Returns what is left; it stays unallocated on the payment = advance / credit.
 */
export async function allocateToOpenDocuments(
  tx: any,
  kind: PartyKind,
  partyId: number,
  paymentId: bigint,
  amount: number,
  exceptDocumentId?: bigint,
): Promise<number> {
  const { doc: model, link, docKey, partyKey } = ledgerSide(tx, kind);
  let remaining = money(amount);
  if (!(remaining > 0)) return 0;
  const docs = await model.findMany({
    where: {
      [partyKey]: partyId,
      deletedAt: null,
      status: { in: POSTED_STATUS_VALUES },
      due: { gt: 0 },
      ...(exceptDocumentId ? { id: { not: exceptDocumentId } } : {}),
    },
    orderBy: [{ id: "asc" }],
  });

  for (const d of docs || []) {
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
        await link.create({
          data: { [docKey]: d.id, paymentId, allocatedAmount: alloc },
        });
        remaining = money(remaining - alloc);
        break;
      }
    }
  }
  return remaining;
}

/**
 * Apply up to `amount` of the party's credit to a document, oldest payment first: first the
 * unallocated part of each payment, then money held by documents that are not posted (a deposit
 * on a pending or cancelled bill is credit in the ledger). The caller limits `amount` to the
 * credit the party really has, and names the cash taken with the bill itself in
 * `exceptPaymentIds`: that is not an advance. Returns the amount actually applied.
 */
export async function applyAdvance(
  tx: any,
  kind: PartyKind,
  partyId: number,
  documentId: bigint,
  amount: number,
  exceptPaymentIds: bigint[] = [],
): Promise<number> {
  if (!(amount > 0)) return 0;
  const side = ledgerSide(tx, kind);
  const rows: any[] = await tx.payment.findMany({
    where: {
      [side.partyKey]: partyId,
      deletedAt: null,
      type: { in: side.moneyTypes },
    },
    include: {
      [side.links]: {
        where: { deletedAt: null },
        include: { [side.docRelation]: { select: { status: true } } },
      },
    },
    orderBy: { id: "asc" },
  });

  const payments = (rows || []).filter((p) => !exceptPaymentIds.includes(p.id));

  let left = money(amount);
  const use = async (paymentId: bigint, alloc: number) => {
    await side.link.create({
      data: {
        [side.docKey]: documentId,
        paymentId,
        allocatedAmount: money(alloc),
      },
    });
    left = money(left - alloc);
  };

  for (const p of payments) {
    if (left <= 0) break;
    const free = unallocatedAmount(p, p[side.links]);
    if (free > 0) await use(p.id, Math.min(free, left));
  }
  for (const p of payments) {
    for (const l of p[side.links] || []) {
      if (left <= 0) break;
      const status = l[side.docRelation]?.status;
      if (
        l[side.docKey] === documentId ||
        status === undefined ||
        isStockedStatus(status)
      )
        continue;
      const held = linkAmount(l, p);
      const alloc = Math.min(held, left);
      if (alloc <= 0) continue;
      await setLinkAllocation(tx, kind, l, held - alloc);
      await moveDocumentPaid(tx, kind, l[side.docKey], -alloc);
      await use(p.id, alloc);
    }
  }
  return money(amount - left);
}
