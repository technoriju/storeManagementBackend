/**
 * Apply the post-audit rules to existing (old) data.
 *
 *   node scripts/backfill-audit-rules.js          -> preview only, writes nothing
 *   node scripts/backfill-audit-rules.js --apply  -> writes the changes
 *
 * What it does
 *  1. Status spelling: sale/purchase status -> canonical (Completed, Pending, Ordered, Draft, Cancelled, Received).
 *  2. Invoice due / paymentStatus: derived from grandTotal - active returns - paid (same rule as the API).
 *  3. Payment type / method spelling: receive|pay and CASH, UPI, CARD, BANK, ... (adjustment rows untouched).
 *  0. Leftovers of bills deleted before the fix: their returns, return items and their own
 *     payments (reference = bill / return number) are soft-deleted, so ledgers stop counting them.
 *  4. Customer and supplier balances: recalculated with the new ledger (only posted documents are owed).
 *
 * Needs a built backend (dist/) for step 4: run `npm run build` first.
 */
const { PrismaClient } = require("@prisma/client");

const APPLY = process.argv.includes("--apply");
const prisma = new PrismaClient();

const SALE_STATUSES = ["Completed", "Pending", "Ordered", "Draft", "Cancelled"];
const PURCHASE_STATUSES = ["Received", "Completed", "Pending", "Ordered", "Draft", "Cancelled"];
const METHODS = { cash: "CASH", upi: "UPI", card: "CARD", bank: "BANK", cheque: "CHEQUE", online: "ONLINE", split: "SPLIT", other: "OTHER" };

const canon = (value, allowed) => allowed.find((a) => a.toLowerCase() === String(value || "").trim().toLowerCase());

function derive(grandTotal, paid, returned) {
  const effective = Math.max(0, Number((grandTotal - returned).toFixed(2)));
  const due = Math.max(0, Number((effective - paid).toFixed(2)));
  const paymentStatus = due === 0 && (paid > 0 || effective === 0) ? "Paid" : paid > 0 ? "Partial" : "Unpaid";
  return { due, paymentStatus };
}

async function documents(kind) {
  const isSale = kind === "sale";
  const model = isSale ? prisma.sale : prisma.purchase;
  const rows = await model.findMany({
    where: { deletedAt: null },
    select: {
      id: true,
      invoiceNumber: true,
      status: true,
      grandTotal: true,
      paid: true,
      due: true,
      paymentStatus: true,
      returns: { where: { deletedAt: null }, select: { totalAmount: true } },
    },
  });
  const changes = [];
  for (const r of rows) {
    const data = {};
    const status = canon(r.status, isSale ? SALE_STATUSES : PURCHASE_STATUSES);
    if (status && status !== r.status) data.status = status;
    const returned = r.returns.reduce((s, x) => s + Number(x.totalAmount || 0), 0);
    const d = derive(Number(r.grandTotal || 0), Number(r.paid || 0), returned);
    if (Math.abs(d.due - Number(r.due || 0)) > 0.009) data.due = d.due;
    if (d.paymentStatus !== r.paymentStatus) data.paymentStatus = d.paymentStatus;
    if (Object.keys(data).length) {
      changes.push({ id: r.id, invoiceNumber: r.invoiceNumber, before: { status: r.status, due: Number(r.due || 0), paymentStatus: r.paymentStatus }, data });
    }
  }
  if (APPLY) for (const c of changes) await model.update({ where: { id: c.id }, data: c.data });
  return { checked: rows.length, changes };
}

async function deletedBillLeftovers() {
  const changes = [];
  for (const [kind, model, partyField, retModel, retItemModel, retFk, retItemFk, refundType] of [
    ["sale", prisma.sale, "customerId", prisma.saleReturn, prisma.saleReturnItem, "saleId", "saleReturnId", "pay"],
    ["purchase", prisma.purchase, "supplierId", prisma.purchaseReturn, prisma.purchaseReturnItem, "purchaseId", "purchaseReturnId", "receive"],
  ]) {
    const bills = await model.findMany({ where: { deletedAt: { not: null } }, select: { id: true, invoiceNumber: true, [partyField]: true } });
    for (const b of bills) {
      const returns = await retModel.findMany({ where: { [retFk]: b.id, deletedAt: null }, select: { id: true, returnNumber: true } });
      const own = await prisma.payment.findMany({
        where: { deletedAt: null, referenceNumber: b.invoiceNumber, [partyField]: b[partyField] ?? null },
        select: { id: true, amount: true },
      });
      const refunds = returns.length
        ? await prisma.payment.findMany({
            where: { deletedAt: null, type: refundType, [partyField]: b[partyField] ?? null, referenceNumber: { in: returns.map((x) => x.returnNumber).filter(Boolean) } },
            select: { id: true, amount: true },
          })
        : [];
      if (returns.length || own.length || refunds.length) {
        changes.push({ kind, invoiceNumber: b.invoiceNumber, returns: returns.length, payments: [...own, ...refunds].map((x) => `#${x.id} ${Number(x.amount)}`) });
        if (APPLY) {
          const now = new Date();
          if (returns.length) {
            const ids = returns.map((x) => x.id);
            await retModel.updateMany({ where: { id: { in: ids } }, data: { deletedAt: now } });
            await retItemModel.updateMany({ where: { [retItemFk]: { in: ids } }, data: { deletedAt: now } });
          }
          const payIds = [...own, ...refunds].map((x) => x.id);
          if (payIds.length) await prisma.payment.updateMany({ where: { id: { in: payIds } }, data: { deletedAt: now } });
        }
      }
    }
  }
  return { checked: "deleted bills", changes };
}

async function payments() {
  const rows = await prisma.payment.findMany({ where: { deletedAt: null }, select: { id: true, type: true, paymentMethod: true } });
  const changes = [];
  for (const r of rows) {
    const data = {};
    const t = String(r.type || "").toLowerCase();
    const type = ["receive", "received"].includes(t) ? "receive" : ["pay", "paid"].includes(t) ? "pay" : null;
    if (type && type !== r.type) data.type = type;
    const m = String(r.paymentMethod || "").toLowerCase();
    if (m !== "adjustment" && METHODS[m] && METHODS[m] !== r.paymentMethod) data.paymentMethod = METHODS[m];
    if (Object.keys(data).length) changes.push({ id: r.id, data });
  }
  if (APPLY) for (const c of changes) await prisma.payment.update({ where: { id: c.id }, data: c.data });
  return { checked: rows.length, changes };
}

async function balances() {
  let customers;
  let suppliers;
  try {
    ({ calculateCustomerLedger: customers } = require("../dist/modules/customers/customers.service"));
    ({ calculateSupplierLedger: suppliers } = require("../dist/modules/suppliers/suppliers.service"));
  } catch (e) {
    return { skipped: "build the backend first (npm run build)" };
  }
  const POSTED = ["Completed", "COMPLETED", "completed", "Received", "RECEIVED", "received"];
  const pay = { where: { deletedAt: null }, select: { id: true, amount: true, type: true, referenceNumber: true, paymentDate: true, createdAt: true, paymentMethod: true } };
  const docSel = {
    id: true, invoiceNumber: true, status: true, grandTotal: true, previousDue: true, advancePayment: true,
    showPreviousBalance: true, createdAt: true, returns: { where: { deletedAt: null }, select: { totalAmount: true } },
  };
  const out = {};
  for (const [kind, model, docs, calc, dateField] of [
    ["customers", prisma.customer, "sales", customers, "saleDate"],
    ["suppliers", prisma.supplier, "purchases", suppliers, "purchaseDate"],
  ]) {
    const rows = await model.findMany({
      where: { deletedAt: null },
      select: {
        id: true, name: true, outstandingBalance: true, openingBalance: true, payments: pay,
        [docs]: { where: { deletedAt: null, status: { in: POSTED } }, select: { ...docSel, [dateField]: true } },
      },
    });
    const changes = [];
    for (const r of rows) {
      const after = calc(r[docs], r.payments, r.openingBalance);
      const before = Number(r.outstandingBalance || 0);
      if (Math.abs(after - before) > 0.009) changes.push({ id: r.id, name: r.name, before, after });
    }
    if (APPLY) for (const c of changes) await model.update({ where: { id: c.id }, data: { outstandingBalance: c.after } });
    out[kind] = { checked: rows.length, changes };
  }
  return out;
}

(async () => {
  console.log(APPLY ? "APPLYING changes" : "PREVIEW (nothing is written; add --apply to write)");
  const leftovers = await deletedBillLeftovers();
  const sales = await documents("sale");
  const purchases = await documents("purchase");
  const pays = await payments();
  const bal = await balances();

  const show = (label, r, fmt) => {
    console.log(`\n${label}: checked ${r.checked}, to change ${r.changes.length}`);
    r.changes.slice(0, 40).forEach((c) => console.log("  " + fmt(c)));
    if (r.changes.length > 40) console.log(`  ... and ${r.changes.length - 40} more`);
  };
  console.log(`
Leftovers of deleted bills: to clean ${leftovers.changes.length}`);
  leftovers.changes.forEach((c) => console.log(`  ${c.kind} ${c.invoiceNumber}: returns ${c.returns}, payments ${c.payments.join(", ") || "-"}`));
  const docFmt = (c) => `${c.invoiceNumber}: ${JSON.stringify(c.before)} -> ${JSON.stringify(c.data)}`;
  show("Sales", sales, docFmt);
  show("Purchases", purchases, docFmt);
  show("Payments", pays, (c) => `#${c.id}: ${JSON.stringify(c.data)}`);
  if (bal.skipped) console.log(`\nBalances: skipped - ${bal.skipped}`);
  else {
    show("Customer balances", bal.customers, (c) => `${c.name}: ${c.before} -> ${c.after}`);
    show("Supplier balances", bal.suppliers, (c) => `${c.name}: ${c.before} -> ${c.after}`);
  }
  await prisma.$disconnect();
})().catch(async (e) => {
  console.error(e);
  await prisma.$disconnect();
  process.exit(1);
});
