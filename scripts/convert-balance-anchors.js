/**
 * Prepare old data for the new customer / supplier ledger. Run it once, with the API stopped,
 * after a database backup and BEFORE the new version starts for the first time.
 *
 *   node scripts/convert-balance-anchors.js          -> preview only, nothing is kept
 *   node scripts/convert-balance-anchors.js --apply  -> writes the changes
 *
 * The old ledger silently restarted from the "previous due" shown on each bill. The new ledger is
 * always: opening balance + bills - returns - payments. Without this script the balance of some
 * customers would change the next time they buy or pay.
 *
 *  1. Every hidden restart becomes a visible "adjustment" entry. No balance changes.
 *  2. A bill never keeps more money than its total; the rest pays the oldest open bills.
 *  3. Money and credit that is on no bill pays the oldest open bills, as far as the balance
 *     says they are paid.
 *  4. The stored balance is set to the ledger. The result must equal the old ledger, otherwise
 *     nothing is changed for that customer / supplier.
 *
 * Bills marked paid without a recorded payment are only listed: someone has to decide.
 * Uses its own copy of both ledgers, so it needs no build.
 */
const { PrismaClient } = require("@prisma/client");

const APPLY = process.argv.includes("--apply");
const prisma = new PrismaClient();
const PREVIEW = Symbol("preview");
const POSTED = ["completed", "received"];

const money = (n) => Number(Number(n || 0).toFixed(2));
const isPosted = (d) => POSTED.includes(String(d.status || "").toLowerCase());
const isAdjustment = (p) => String(p.paymentMethod || "").toLowerCase() === "adjustment";
const returned = (d) => d.returns.reduce((s, r) => s + Number(r.totalAmount || 0), 0);
const billTotal = (d) => Math.max(0, money(Number(d.grandTotal || 0) - returned(d)));
const linkAmount = (l) => Number(l.allocatedAmount ?? l.payment?.amount ?? 0);
const time = (row) => new Date(row.createdAt).getTime();
const byTime = (a, b) => time(a) - time(b) || Number(a.id) - Number(b.id);

const SIDES = [
  { party: "customer", key: "customerId", doc: "sale", docs: "sales", link: "salePayment", linkKey: "saleId", lowers: ["receive", "received", "adjustment_credit"], less: "receive", more: "pay", ownType: "receive" },
  { party: "supplier", key: "supplierId", doc: "purchase", docs: "purchases", link: "purchasePayment", linkKey: "purchaseId", lowers: ["pay", "paid", "adjustment_debit"], less: "pay", more: "receive", ownType: "pay" },
];

const signed = (side, p) =>
  side.lowers.includes(String(p.type || side.ownType).toLowerCase()) ? -Number(p.amount || 0) : Number(p.amount || 0);

/** The ledger of the old version, with the restarts it made on the way. */
function oldLedger(side, party) {
  const bills = party[side.docs].filter(isPosted).sort(byTime);
  const payments = [...party.payments].sort(byTime);
  const adjusted = new Set(payments.filter(isAdjustment).map((p) => String(p.referenceNumber || "")).filter(Boolean));
  const restarts = [];
  let balance = Number(party.openingBalance || 0);
  let i = 0;
  for (const b of bills) {
    while (i < payments.length && time(payments[i]) < time(b)) balance += signed(side, payments[i++]);
    if (b.showPreviousBalance && !adjusted.has(String(b.invoiceNumber || ""))) {
      const shown = Number(b.previousDue || 0) - Number(b.advancePayment || 0);
      if (Math.abs(shown - balance) > 0.001) {
        restarts.push({ bill: b, amount: money(shown - balance) });
        balance = shown;
      }
    }
    balance += Number(b.grandTotal || 0) - returned(b);
  }
  while (i < payments.length) balance += signed(side, payments[i++]);
  return { balance: money(balance), restarts };
}

const newLedger = (side, party) =>
  money(
    Number(party.openingBalance || 0) +
      party[side.docs].filter(isPosted).reduce((s, b) => s + Number(b.grandTotal || 0) - returned(b), 0) +
      party.payments.reduce((s, p) => s + signed(side, p), 0),
  );

const loadParty = (tx, side, id) =>
  tx[side.party].findUnique({
    where: { id },
    include: {
      payments: { where: { deletedAt: null } },
      [side.docs]: {
        where: { deletedAt: null },
        orderBy: { id: "asc" },
        include: {
          returns: { where: { deletedAt: null }, select: { totalAmount: true } },
          payments: { where: { deletedAt: null, payment: { deletedAt: null } }, orderBy: { id: "asc" }, include: { payment: true } },
        },
      },
    },
  });

async function convert(tx, side, id) {
  const out = { restarts: [], freed: [], closed: [], review: [] };
  let party = await loadParty(tx, side, id);
  const before = oldLedger(side, party);

  // 1. Hidden restarts become adjustment entries, dated just before their bill
  for (const r of before.restarts) {
    const at = new Date(time(r.bill) - 1);
    await tx.payment.create({
      data: {
        paymentDate: at,
        createdAt: at,
        amount: Math.abs(r.amount),
        paymentMethod: "adjustment",
        referenceNumber: r.bill.invoiceNumber,
        type: r.amount > 0 ? side.more : side.less,
        notes: `Previous balance entered on ${r.bill.invoiceNumber} (${r.amount > 0 ? "+" : "-"}Rs ${Math.abs(r.amount).toFixed(2)}, converted)`,
        [side.key]: id,
      },
    });
    out.restarts.push(`${r.bill.invoiceNumber}: ${r.amount > 0 ? "+" : ""}${r.amount.toFixed(2)}`);
  }
  if (before.restarts.length) party = await loadParty(tx, side, id);

  // 2. Bills never hold more than their total, and show exactly the payments applied to them
  const paid = new Map();
  for (const b of party[side.docs]) {
    const applied = money(b.payments.reduce((s, l) => s + linkAmount(l), 0));
    paid.set(b.id, Number(b.paid || 0));
    if (applied + 0.009 < Number(b.paid || 0)) {
      out.review.push(`${b.invoiceNumber}: shows paid ${money(b.paid).toFixed(2)}, recorded payments ${applied.toFixed(2)}`);
      continue;
    }
    let over = Math.max(0, money(applied - billTotal(b)));
    if (over > 0) out.freed.push(`${b.invoiceNumber}: ${over.toFixed(2)}`);
    paid.set(b.id, money(applied - over));
    for (const l of [...b.payments].reverse()) {
      if (over <= 0) break;
      const cut = Math.min(over, linkAmount(l));
      const keep = money(linkAmount(l) - cut);
      await tx[side.link].update({ where: { id: l.id }, data: keep > 0 ? { allocatedAmount: keep } : { deletedAt: new Date() } });
      l.allocatedAmount = keep;
      over = money(over - cut);
    }
  }

  // 3. Free money pays the oldest open bills
  const used = new Map();
  for (const b of party[side.docs]) for (const l of b.payments) used.set(l.paymentId, money((used.get(l.paymentId) || 0) + linkAmount(l)));
  const free = party.payments
    .filter((p) => signed(side, p) < 0)
    .sort(byTime)
    .map((p) => ({ id: p.id, left: money(Number(p.amount) - (used.get(p.id) || 0)) }))
    .filter((p) => p.left > 0);
  const due = (b) => Math.max(0, money(billTotal(b) - paid.get(b.id)));
  const open = party[side.docs].filter(isPosted);
  const balance = newLedger(side, party);
  let spare = money(open.reduce((s, b) => s + due(b), 0) - Math.max(0, balance));
  for (const b of open) {
    let closed = 0;
    for (const p of free) {
      const amount = money(Math.min(due(b), p.left, spare));
      if (!(amount > 0)) continue;
      await tx[side.link].create({ data: { [side.linkKey]: b.id, paymentId: p.id, allocatedAmount: amount } });
      paid.set(b.id, money(paid.get(b.id) + amount));
      p.left = money(p.left - amount);
      spare = money(spare - amount);
      closed = money(closed + amount);
    }
    if (closed > 0) out.closed.push(`${b.invoiceNumber}: ${closed.toFixed(2)}${due(b) > 0 ? ` (still due ${due(b).toFixed(2)})` : " (now paid)"}`);
  }
  for (const b of party[side.docs]) {
    const p = paid.get(b.id);
    if (Math.abs(p - Number(b.paid || 0)) < 0.005) continue;
    const d = due(b);
    await tx[side.doc].update({ where: { id: b.id }, data: { paid: p, due: d, paymentStatus: d === 0 ? "Paid" : p > 0 ? "Partial" : "Unpaid" } });
  }

  // 4. Balance
  if (Math.abs(balance - before.balance) > 0.009) throw new Error(`balance would change from ${before.balance} to ${balance}`);
  if (Math.abs(balance - Number(party.outstandingBalance)) > 0.009) {
    out.stored = `${money(party.outstandingBalance).toFixed(2)} -> ${balance.toFixed(2)}`;
    await tx[side.party].update({ where: { id }, data: { outstandingBalance: balance } });
  }
  out.balance = balance;
  return out;
}

async function main() {
  console.log(APPLY ? "APPLY: changes are written\n" : "PREVIEW: nothing is written. Add --apply to write.\n");
  let failed = 0;
  for (const side of SIDES) {
    const parties = await prisma[side.party].findMany({ select: { id: true, name: true }, orderBy: { id: "asc" } });
    const count = { restarts: 0, freed: 0, closed: 0, review: 0, stored: 0, parties: 0 };
    console.log(`===== ${side.party.toUpperCase()}S (${parties.length}) =====`);
    for (const { id, name } of parties) {
      let r;
      try {
        await prisma.$transaction(
          async (tx) => {
            r = await convert(tx, side, id);
            if (!APPLY) throw PREVIEW;
          },
          { timeout: 60000 },
        );
      } catch (e) {
        if (e !== PREVIEW) {
          failed++;
          console.log(`#${id} ${name}: NOT CHANGED - ${e.message}`);
          continue;
        }
      }
      for (const k of ["restarts", "freed", "closed", "review"]) count[k] += r[k].length;
      if (r.stored) count.stored++;
      if (!r.restarts.length && !r.freed.length && !r.closed.length && !r.review.length && !r.stored) continue;
      count.parties++;
      console.log(`#${id} ${name}: balance ${r.balance.toFixed(2)}`);
      if (r.restarts.length) console.log(`   adjustment entries   ${r.restarts.join("; ")}`);
      if (r.freed.length) console.log(`   overpaid, released   ${r.freed.join("; ")}`);
      if (r.closed.length) console.log(`   old bills settled    ${r.closed.join("; ")}`);
      if (r.stored) console.log(`   stored balance       ${r.stored}`);
      if (r.review.length) console.log(`   PLEASE CHECK         ${r.review.join("; ")}`);
    }
    console.log(
      `${side.party}s touched: ${count.parties} | adjustment entries: ${count.restarts} | overpaid bills: ${count.freed} | old bills settled: ${count.closed} | balances corrected: ${count.stored} | to check: ${count.review}\n`,
    );
  }
  if (failed) console.log(`${failed} not changed, see above.`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
