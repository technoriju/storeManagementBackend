import { BadRequestException } from "@nestjs/common";
import { assertYearOpen } from "../../common/financial-year";
import { recalculateCustomerBalance } from "../customers/customers.service";
import { recalculateSupplierBalance } from "../suppliers/suppliers.service";
import { POSTED_STATUS_VALUES } from "../inventory/stock-ledger.helper";
import {
  allocateToOpenDocuments,
  applyAdvance,
  isAdjustment,
  ledgerSide,
  linkAmount,
  money,
  moveDocumentPaid,
  PartyKind,
  setLinkAllocation,
} from "./allocation.helper";
import { normalizePaymentMethod } from "./payment-types";
import { voidPayments } from "./payment-void.helper";
import { accountForMethod, moveAccount } from "./payment-account.helper";

/**
 * How a sale or purchase is paid. One rule for create, edit, return and delete:
 *
 * - Only cash really taken with the bill creates a payment. An advance is used only as far as the
 *   party's ledger really shows a credit, and never turns into cash.
 * - `paid` of a bill is what is applied to that bill, so it never exceeds the bill.
 * - Cash beyond the bill pays the party's oldest open bills; what is left stays as advance.
 * - Edit, return and delete move only the difference.
 */

const EPS = 0.005;
const sum = (rows: any[], f: (r: any) => number) =>
  money(rows.reduce((s, r) => s + f(r), 0));

export const recalculatePartyBalance = (
  tx: any,
  kind: PartyKind,
  partyId: number,
): Promise<number> =>
  kind === "sale"
    ? recalculateCustomerBalance(tx, partyId)
    : recalculateSupplierBalance(tx, partyId);

export interface DocumentPayments {
  /** Payments taken with this bill (reference = bill number), each with its link to the bill. */
  own: Array<{ payment: any; link: any | null }>;
  /** Links of advances and of payments recorded elsewhere. */
  others: any[];
}

/**
 * Which payments with the number of this bill were really made with it. A supplier's bill numbers
 * start again every year, so last year's bill can have the same number. A payment names its bill
 * (`purchaseId`); one without it is older than that rule and belongs to the first bill with the number.
 */
export async function ownBillPayments(
  tx: any,
  kind: PartyKind,
  doc: { id: bigint; invoiceNumber: string; supplierId?: number | null },
): Promise<(payment: any) => boolean> {
  if (kind === "sale") return () => true;
  const first = doc.supplierId
    ? await tx.purchase?.findFirst?.({
        where: {
          supplierId: doc.supplierId,
          invoiceNumber: doc.invoiceNumber,
          deletedAt: null,
          id: { lt: doc.id },
        },
        select: { id: true },
      })
    : null;
  const isFirst = !(first && first.id < doc.id);
  return (p) => (p.purchaseId ? p.purchaseId === doc.id : isFirst);
}

export async function loadDocumentPayments(
  tx: any,
  kind: PartyKind,
  doc: { id: bigint; invoiceNumber: string },
  partyId: number | null | undefined,
): Promise<DocumentPayments> {
  const side = ledgerSide(tx, kind);
  const rows: any[] =
    (await side.link.findMany({
      where: { [side.docKey]: doc.id, deletedAt: null },
      include: { payment: true },
      orderBy: { id: "asc" },
    })) || [];
  const links = rows.filter((l) => l.payment && !l.payment.deletedAt);
  const ofThisBill = await ownBillPayments(tx, kind, {
    ...doc,
    supplierId: partyId,
  });
  const isOwn = (p: any) =>
    ofThisBill(p) &&
    p.referenceNumber === doc.invoiceNumber &&
    !isAdjustment(p) &&
    (!p.type || side.moneyTypes.includes(String(p.type).toLowerCase()));

  const own: DocumentPayments["own"] = [];
  const others: any[] = [];
  const byPayment = new Map<unknown, any>();
  for (const l of links) {
    // One payment can have reached this bill twice (freed credit that came back). Count it once
    const first = byPayment.get(l.payment.id);
    if (first) {
      const both = money(linkAmount(first) + linkAmount(l));
      await setLinkAllocation(tx, kind, l, 0);
      await setLinkAllocation(tx, kind, first, both);
      first.allocatedAmount = both;
      continue;
    }
    byPayment.set(l.payment.id, l);
    if (isOwn(l.payment)) own.push({ payment: l.payment, link: l });
    else others.push(l);
  }
  // Cash taken with this bill can be applied entirely to older bills: then no link leads to it
  if (partyId && tx.payment?.findMany) {
    const byReference: any[] =
      (await tx.payment.findMany({
        where: {
          referenceNumber: doc.invoiceNumber,
          [side.partyKey]: partyId,
          type: { in: side.moneyTypes },
          deletedAt: null,
        },
        orderBy: { id: "asc" },
      })) || [];
    for (const p of byReference) {
      if (isOwn(p) && !own.some((o) => o.payment.id === p.id))
        own.push({ payment: p, link: null });
    }
  }
  return { own, others };
}

/** The payments taken with a bill and its balance adjustment carry the bill number: they follow a new one. */
export async function renumberPayments(
  tx: any,
  kind: PartyKind,
  doc: { id: bigint; invoiceNumber: string },
  payments: DocumentPayments,
  partyId: number | null | undefined,
  billNo: string,
) {
  const ofThisBill = await ownBillPayments(tx, kind, {
    ...doc,
    supplierId: partyId,
  });
  const adjustments: any[] = partyId
    ? await tx.payment.findMany({
        where: {
          referenceNumber: doc.invoiceNumber,
          [ledgerSide(tx, kind).partyKey]: partyId,
          paymentMethod: "adjustment",
          deletedAt: null,
        },
      })
    : [];
  const ids = [
    ...payments.own.map((x) => x.payment.id),
    ...adjustments
      .filter((p) => isAdjustment(p) && ofThisBill(p))
      .map((p) => p.id),
  ];
  if (ids.length > 0) {
    await tx.payment.updateMany({
      where: { id: { in: ids }, deletedAt: null },
      data: {
        referenceNumber: billNo,
        ...(kind === "purchase" && { purchaseId: doc.id }),
      },
    });
  }
}

export const cashOf = (p: DocumentPayments): number =>
  sum(p.own, (o) => Number(o.payment.amount || 0));

/** An advance existed before the bill; a receipt for the bill came later. */
const isAdvanceLink = (l: any, documentCreatedAt?: Date | null) =>
  isAdjustment(l.payment) ||
  Boolean(
    documentCreatedAt &&
    l.payment?.createdAt &&
    new Date(l.payment.createdAt) <= new Date(documentCreatedAt),
  );

/**
 * Cash received with a bill, from what an edit request sends. New clients send `cashReceived`.
 * Older clients send only `paid` = cash + advance used + previous due collected.
 * Returns undefined when the payment was not changed.
 */
export function resolveEditedCash(o: {
  kind: PartyKind;
  cashReceived?: any;
  paid?: any;
  storedPaid: any;
  payments: DocumentPayments;
  documentCreatedAt?: Date | null;
  advanceClaim: number;
  storedAdvanceClaim: number;
  partyChanged: boolean;
}): number | undefined {
  if (o.cashReceived !== undefined && o.cashReceived !== null)
    return money(o.cashReceived);
  if (o.paid === undefined || o.paid === null) return undefined;

  const paid = Number(o.paid);
  const cash = cashOf(o.payments);
  const others = o.partyChanged ? [] : o.payments.others;
  const applied = sum(others, (l) => linkAmount(l));
  const advanceUsed = sum(
    others.filter((l) => isAdvanceLink(l, o.documentCreatedAt)),
    (l) => linkAmount(l),
  );
  const receipts = money(applied - advanceUsed);

  if (Math.abs(o.advanceClaim - o.storedAdvanceClaim) < EPS) {
    // The bill's own figure, or the full amount received, sent back untouched
    if (Math.abs(paid - Number(o.storedPaid || 0)) < EPS) return undefined;
    if (Math.abs(paid - (cash + applied)) < EPS) return undefined;
  }
  // Payments recorded elsewhere are not edited here, so paid cannot drop below them
  if (paid + EPS < receipts) {
    throw new BadRequestException(
      `Paid ${paid.toFixed(2)} is less than the ${receipts.toFixed(2)} already ${o.kind === "sale" ? "received for this sale" : "paid on this bill"} through other payments (advance / Payments screen). Edit or delete those payments instead.`,
    );
  }
  // Bills saved before this rule may show an advance that was stored as cash
  const storedAsCash = Math.min(
    Math.max(0, o.storedAdvanceClaim - advanceUsed),
    cash,
  );
  const covered = Math.max(
    receipts + Math.min(advanceUsed, o.advanceClaim),
    o.advanceClaim - storedAsCash,
  );
  return Math.max(0, money(paid - covered));
}

const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString();

/**
 * Money taken or given back with a bill or return counts on the day of that document, also when it
 * is typed or synced later. A document of today keeps the time of entry.
 */
export function moneyDate(documentDate?: Date | string | null): Date {
  const now = new Date();
  const date = documentDate ? new Date(documentDate) : now;
  return sameDay(date, now) ? now : date;
}

/** A bill got another date: the cash taken with it goes along, money paid on another day stays. */
export async function moveBillMoney(
  tx: any,
  payments: DocumentPayments,
  from: Date,
  to?: Date,
) {
  if (!to || sameDay(from, to)) return;
  for (const { payment } of payments.own) {
    if (!payment.paymentDate || !sameDay(payment.paymentDate, from)) continue;
    await assertYearOpen(tx, from, to);
    payment.paymentDate = moneyDate(to);
    await tx.payment.update({
      where: { id: payment.id },
      data: { paymentDate: payment.paymentDate, updatedAt: new Date() },
    });
  }
}

export interface SettleOptions {
  doc: { id: bigint; invoiceNumber: string; createdAt?: Date | null };
  payments: DocumentPayments;
  partyId: number | null;
  /** The bill moved to another customer / supplier. */
  partyChanged?: boolean;
  /** Grand total less active returns. */
  billTotal: number;
  posted: boolean;
  /** Cash taken with this bill; undefined = unchanged. */
  cash?: number;
  /** Advance to use on this bill; undefined = unchanged. */
  advance?: number;
  paymentMethod?: string;
  paymentDate?: Date;
  /** Record additional cash as its own payment instead of raising the existing one. */
  separatePayment?: boolean;
  /** Part of the money freed here that was handed back in cash (refund on a return). */
  refunded?: number;
}

/** Bring the payments of one bill in line with it. Returns the amount applied to the bill. */
export async function settleDocument(
  tx: any,
  kind: PartyKind,
  o: SettleOptions,
): Promise<number> {
  const side = ledgerSide(tx, kind);
  const { doc, partyId } = o;
  const billTotal = Math.max(0, money(o.billTotal));
  const own = o.payments.own.map((x) => ({ ...x }));
  let others = [...o.payments.others];

  // Receipts for this bill that it no longer needs; they pay the party's other open bills
  const freedReceipts: Array<{ paymentId: bigint; amount: number }> = [];
  const cutLinks = async (links: any[], amount: number) => {
    let left = money(amount);
    for (const l of [...links].reverse()) {
      if (left <= 0) break;
      const has = linkAmount(l);
      const cut = Math.min(has, left);
      await setLinkAllocation(tx, kind, l, money(has - cut));
      l.allocatedAmount = money(has - cut);
      left = money(left - cut);
      if (!isAdvanceLink(l, doc.createdAt))
        freedReceipts.push({ paymentId: l.paymentId, amount: cut });
    }
  };

  // Links of this bill's own payments to other (older) bills
  const elsewhere: any[] =
    own.length > 0
      ? (
          (await side.link.findMany({
            where: {
              paymentId: { in: own.map((x) => x.payment.id) },
              deletedAt: null,
            },
            orderBy: { id: "asc" },
          })) || []
        ).filter(
          (l: any) =>
            own.some((x) => x.payment.id === l.paymentId) &&
            l[side.docKey] !== undefined &&
            l[side.docKey] !== doc.id,
        )
      : [];
  const giveBack = async (l: any, payment: any, amount: number) => {
    const has = linkAmount(l, payment);
    await setLinkAllocation(tx, kind, l, money(has - amount));
    l.allocatedAmount = money(has - amount);
    await moveDocumentPaid(tx, kind, l[side.docKey], -amount);
  };
  const linksElsewhere = (payment: any) =>
    elsewhere.filter((l) => l.paymentId === payment.id);
  const usedOf = (x: { payment: any; link: any | null }) =>
    sum(linksElsewhere(x.payment), (l) => linkAmount(l, x.payment)) +
    (x.link ? linkAmount(x.link, x.payment) : 0);
  const freeOf = (x: { payment: any; link: any | null }) =>
    Math.max(0, money(Number(x.payment.amount || 0) - usedOf(x)));

  // 1. Moved to another party: advances and receipts stay with the old one as credit, the cash
  //    taken with the bill goes along and no longer pays the old party's bills
  if (o.partyChanged) {
    await cutLinks(
      others,
      sum(others, (l) => linkAmount(l)),
    );
    others = [];
    freedReceipts.length = 0;
    for (const x of own) {
      for (const l of linksElsewhere(x.payment))
        await giveBack(l, x.payment, linkAmount(l, x.payment));
      await assertYearOpen(tx, x.payment.paymentDate);
      await tx.payment.update({
        where: { id: x.payment.id },
        data: {
          [side.partyKey]: partyId,
          ...(kind === "purchase" && { purchaseId: doc.id }),
        },
      });
    }
  }

  // 2. Cash taken with this bill
  const oldCash = sum(own, (x) => Number(x.payment.amount || 0));
  const delta = o.cash === undefined ? 0 : money(o.cash - oldCash);
  let extra = 0;
  const setAmount = async (payment: any, amount: number) => {
    await assertYearOpen(tx, payment.paymentDate);
    const method = o.paymentMethod
      ? normalizePaymentMethod(o.paymentMethod)
      : undefined;
    const data: any = { amount, updatedAt: new Date() };
    if (method) data.paymentMethod = method;
    if (payment.bankAccountId) {
      const sign = kind === "sale" ? 1 : -1;
      const account =
        method && method !== payment.paymentMethod
          ? await accountForMethod(tx, method)
          : payment.bankAccountId;
      if (account === payment.bankAccountId) {
        const change = money(amount - Number(payment.amount || 0));
        await moveAccount(tx, account, sign * change, payment.createdAt);
      } else {
        const old = Number(payment.amount || 0);
        await moveAccount(
          tx,
          payment.bankAccountId,
          -sign * old,
          payment.createdAt,
        );
        await moveAccount(tx, account, sign * amount, payment.createdAt);
        data.bankAccountId = account;
        payment.bankAccountId = account;
      }
    }
    await tx.payment.update({ where: { id: payment.id }, data });
    if (method) payment.paymentMethod = method;
    payment.amount = amount;
  };
  if (delta > 0) {
    if (own.length > 0 && !o.separatePayment) {
      const primary = own[0].payment;
      // A legacy link means "the whole payment": fix its amount before the payment grows
      if (own[0].link) own[0].link.allocatedAmount = linkAmount(own[0].link);
      await setAmount(primary, money(Number(primary.amount || 0) + delta));
    } else {
      const bankAccountId = await accountForMethod(tx, o.paymentMethod);
      const created = await tx.payment.create({
        data: {
          bankAccountId,
          paymentDate: o.paymentDate || new Date(),
          amount: delta,
          paymentMethod: normalizePaymentMethod(o.paymentMethod),
          referenceNumber: doc.invoiceNumber,
          type: kind === "sale" ? "receive" : "pay",
          [side.partyKey]: partyId,
          ...(kind === "purchase" && { purchaseId: doc.id }),
        },
      });
      await moveAccount(tx, bankAccountId, kind === "sale" ? delta : -delta);
      own.push({ payment: { ...created, amount: delta }, link: null });
    }
    extra = delta;
  } else if (delta < 0) {
    let shortfall = -delta;
    for (const x of [...own].reverse()) {
      if (shortfall <= 0) break;
      const cut = Math.min(shortfall, Number(x.payment.amount || 0));
      const amount = money(Number(x.payment.amount || 0) - cut);
      let over = Math.max(0, money(usedOf(x) - amount));
      for (const l of linksElsewhere(x.payment).reverse()) {
        const back = Math.min(over, linkAmount(l, x.payment));
        if (back <= 0) continue;
        await giveBack(l, x.payment, back);
        over = money(over - back);
      }
      if (x.link && over > 0) {
        const here = money(linkAmount(x.link, x.payment) - over);
        await setLinkAllocation(tx, kind, x.link, here);
        x.link = here > 0 ? { ...x.link, allocatedAmount: here } : null;
      }
      if (amount > 0) await setAmount(x.payment, amount);
      else {
        await voidPayments(tx, { id: { in: [x.payment.id] } });
        x.payment.amount = 0;
      }
      shortfall = money(shortfall - cut);
    }
  }

  // 3. Money from elsewhere: never more than the bill, and advance only as far as it is real
  const othersOver = money(sum(others, (l) => linkAmount(l)) - billTotal);
  if (othersOver > 0) await cutLinks(others, othersOver);
  let otherPaid = sum(others, (l) => linkAmount(l));
  if (o.advance !== undefined && partyId) {
    const advances = others.filter((l) => isAdvanceLink(l, doc.createdAt));
    const used = sum(advances, (l) => linkAmount(l));
    const receipts = money(otherPaid - used);
    const want = Math.min(o.advance, Math.max(0, money(billTotal - receipts)));
    if (want < used) {
      await cutLinks(advances, money(used - want));
      otherPaid = money(otherPaid - (used - want));
    } else if (want > used) {
      const balance = await recalculatePartyBalance(tx, kind, partyId);
      // Credit the party has apart from this bill and the cash taken with it
      const credit = money(
        (o.posted ? billTotal : 0) -
          balance -
          sum(own, (x) => Number(x.payment.amount || 0)),
      );
      const more = money(Math.min(want - used, credit - used - receipts));
      otherPaid = money(
        otherPaid +
          (await applyAdvance(
            tx,
            kind,
            partyId,
            doc.id,
            more,
            own.map((x) => x.payment.id),
          )),
      );
    }
  }

  // 4. This bill's own cash: the bill first, then the oldest open bills, the rest is advance
  const need = Math.max(0, money(billTotal - otherPaid));
  let here = sum(own, (x) => (x.link ? linkAmount(x.link, x.payment) : 0));
  for (const x of [...own].reverse()) {
    if (here <= need || !x.link) continue;
    const has = linkAmount(x.link, x.payment);
    const cut = Math.min(has, money(here - need));
    await setLinkAllocation(tx, kind, x.link, money(has - cut));
    x.link =
      has - cut > 0 ? { ...x.link, allocatedAmount: money(has - cut) } : null;
    here = money(here - cut);
    extra = money(extra + cut);
  }
  for (const x of own) {
    const add = Math.min(freeOf(x), money(need - here));
    if (add <= 0) continue;
    if (x.link) {
      const total = money(linkAmount(x.link, x.payment) + add);
      await setLinkAllocation(tx, kind, x.link, total);
      x.link = { ...x.link, allocatedAmount: total };
    } else {
      x.link = {
        ...(await side.link.create({
          data: {
            [side.docKey]: doc.id,
            paymentId: x.payment.id,
            allocatedAmount: add,
          },
        })),
        allocatedAmount: add,
      };
    }
    here = money(here + add);
    extra = Math.max(0, money(extra - add));
  }
  if (partyId) {
    const spare = [...freedReceipts];
    for (const x of own) {
      const amount = Math.min(extra, freeOf(x));
      if (amount > 0) spare.push({ paymentId: x.payment.id, amount });
      extra = money(extra - Math.max(0, amount));
    }
    let refunded = Number(o.refunded || 0);
    for (const f of spare) {
      const handedBack = Math.min(refunded, f.amount);
      refunded = money(refunded - handedBack);
      await allocateToOpenDocuments(
        tx,
        kind,
        partyId,
        f.paymentId,
        money(f.amount - handedBack),
        doc.id,
      );
    }
  }
  return money(otherPaid + here);
}

/** Payments about to be voided with their bill stop paying any other bill. */
export async function releaseOtherDocuments(
  tx: any,
  kind: PartyKind,
  paymentIds: bigint[],
  documentId: bigint,
) {
  if (paymentIds.length === 0) return;
  const side = ledgerSide(tx, kind);
  const links: any[] =
    (await side.link.findMany({
      where: { paymentId: { in: paymentIds }, deletedAt: null },
      include: { payment: true },
    })) || [];
  for (const l of links) {
    if (
      l[side.docKey] === undefined ||
      l[side.docKey] === documentId ||
      !paymentIds.includes(l.paymentId)
    )
      continue;
    await setLinkAllocation(tx, kind, l, 0);
    await moveDocumentPaid(tx, kind, l[side.docKey], -linkAmount(l));
  }
}

/**
 * Change of the running balance asked for on a bill ("previous due is really ..."), kept as one
 * adjustment payment per bill. A positive amount means the party owes more. An amount the party
 * no longer owes closes its oldest open bills, so they are not collected a second time.
 */
export async function recordBalanceAdjustment(
  tx: any,
  kind: PartyKind,
  o: {
    doc: { id: bigint; invoiceNumber: string };
    partyId: number;
    amount: number;
  },
) {
  const { invoiceNumber } = o.doc;
  const side = ledgerSide(tx, kind);
  const ofThisBill = await ownBillPayments(tx, kind, {
    ...o.doc,
    supplierId: o.partyId,
  });
  const owesMore = kind === "sale" ? "pay" : "receive";
  const owesLess = kind === "sale" ? "receive" : "pay";
  const existing: any[] = (
    (await tx.payment.findMany?.({
      where: {
        referenceNumber: invoiceNumber,
        [side.partyKey]: o.partyId,
        paymentMethod: "adjustment",
        deletedAt: null,
      },
      orderBy: { id: "asc" },
    })) || []
  ).filter((p) => isAdjustment(p) && ofThisBill(p));
  const stored = sum(existing, (p) =>
    String(p.type).toLowerCase() === owesMore
      ? Number(p.amount)
      : -Number(p.amount),
  );
  const total = money(stored + o.amount);
  if (existing.length > 0) {
    const ids = existing.map((p) => p.id);
    await releaseOtherDocuments(tx, kind, ids, -1n);
    await voidPayments(tx, { id: { in: ids } });
  }
  if (Math.abs(total) < 0.001) return;
  const created = await tx.payment.create({
    data: {
      paymentDate: new Date(),
      amount: Math.abs(total),
      paymentMethod: "adjustment",
      referenceNumber: invoiceNumber,
      type: total > 0 ? owesMore : owesLess,
      notes: `Mutual balance adjustment (${total > 0 ? "+" : "-"}Rs ${Math.abs(total).toFixed(2)}) on ${invoiceNumber}`,
      [side.partyKey]: o.partyId,
      ...(kind === "purchase" && { purchaseId: o.doc.id }),
    },
  });
  if (total < 0)
    await allocateToOpenDocuments(
      tx,
      kind,
      o.partyId,
      created.id,
      -total,
      o.doc.id,
    );
}

/**
 * Use credit the party really has on a bill whose total went up again (a return was deleted).
 * Returns the amount applied.
 */
export async function payFromFreeCredit(
  tx: any,
  kind: PartyKind,
  partyId: number,
  documentId: bigint,
  amount: number,
): Promise<number> {
  const side = ledgerSide(tx, kind);
  const doc = await side.doc.findUnique({ where: { id: documentId } });
  const wanted = Math.min(amount, Number(doc?.due || 0));
  if (!(wanted > 0)) return 0;
  const balance = await recalculatePartyBalance(tx, kind, partyId);
  const open = await side.doc.aggregate({
    where: {
      [side.partyKey]: partyId,
      deletedAt: null,
      status: { in: POSTED_STATUS_VALUES },
    },
    _sum: { due: true },
  });
  const credit = money(Number(open?._sum?.due || 0) - balance);
  const applied = await applyAdvance(
    tx,
    kind,
    partyId,
    documentId,
    Math.min(wanted, credit),
  );
  await moveDocumentPaid(tx, kind, documentId, applied);
  return applied;
}
