import { recalculateCustomerBalance } from "../customers/customers.service";
import { recalculateSupplierBalance } from "../suppliers/suppliers.service";
import { derivePaymentState } from "../../common/money/document-totals";
import { PartyKind } from "./allocation.helper";
import {
  moneyDate,
  moveBillMoney,
  cashOf,
  loadDocumentPayments,
  payFromFreeCredit,
  recordBalanceAdjustment,
  resolveEditedCash,
  settleDocument,
} from "./settlement.helper";

/** Just enough of Prisma, in memory, to follow real money through several bills. */
function memoryDb(kind: PartyKind) {
  const sale = kind === "sale";
  const docKey = sale ? "saleId" : "purchaseId";
  const partyKey = sale ? "customerId" : "supplierId";
  const docs: any[] = [];
  const links: any[] = [];
  const payments: any[] = [];
  const party: any = { id: 1, openingBalance: 0, outstandingBalance: 0 };
  let clock = 0;
  const now = () => new Date(1700000000000 + ++clock * 1000);
  const match = (row: any, where: any = {}): boolean =>
    Object.entries(where).every(([k, v]: [string, any]) => {
      const x = row[k] ?? null;
      if (v === null || typeof v !== "object" || v instanceof Date)
        return x === (v ?? null);
      if (v.in) return v.in.includes(x);
      if (v.not !== undefined) return x !== v.not;
      if (v.gt !== undefined) return x > v.gt;
      if (v.gte !== undefined) return x >= v.gte;
      if (v.lt !== undefined) return x < v.lt;
      throw new Error(`where ${k} not supported`);
    });
  const table = (rows: any[], join: (r: any) => any = (r) => ({ ...r })) => ({
    findMany: async (a: any = {}) =>
      rows.filter((r) => match(r, a.where)).map(join),
    findUnique: async (a: any) => {
      const r = rows.find((x) => match(x, a.where));
      return r ? join(r) : null;
    },
    findFirst: async (a: any) => {
      const r = rows.find((x) => match(x, a.where));
      return r ? join(r) : null;
    },
    create: async (a: any) => {
      const r = {
        id: BigInt(rows.length + 1),
        deletedAt: null,
        createdAt: now(),
        ...a.data,
      };
      rows.push(r);
      return { ...r };
    },
    update: async (a: any) =>
      Object.assign(
        rows.find((x) => match(x, a.where)),
        a.data,
      ),
    updateMany: async (a: any) => {
      const hit = rows.filter((r) => match(r, a.where));
      for (const r of hit)
        for (const [k, v] of Object.entries<any>(a.data))
          r[k] =
            v?.increment !== undefined
              ? r[k] + v.increment
              : v?.decrement !== undefined
                ? r[k] - v.decrement
                : v;
      return { count: hit.length };
    },
    aggregate: async (a: any) => ({
      _sum: {
        due: rows
          .filter((r) => match(r, a.where))
          .reduce((s, r) => s + r.due, 0),
      },
    }),
  });
  const active = (rows: any[]) => rows.filter((r) => !r.deletedAt);
  const partyTable = {
    findUnique: async () => ({
      ...party,
      payments: active(payments),
      [sale ? "sales" : "purchases"]: active(docs).map((d) => ({
        ...d,
        returns: active(returns).filter((r) => r[docKey] === d.id),
      })),
    }),
    update: async (a: any) => Object.assign(party, a.data),
  };
  const returns: any[] = [];
  const linkTable = table(links, (l) => ({
    ...l,
    payment: payments.find((p) => p.id === l.paymentId),
  }));
  const paymentTable = table(payments, (p) => ({
    ...p,
    [sale ? "salePayments" : "purchasePayments"]: active(links)
      .filter((l) => l.paymentId === p.id)
      .map((l) => ({
        ...l,
        [sale ? "sale" : "purchase"]: docs.find((d) => d.id === l[docKey]),
      })),
  }));
  const tx: any = {
    payment: paymentTable,
    [sale ? "sale" : "purchase"]: table(docs),
    [sale ? "salePayment" : "purchasePayment"]: linkTable,
    [sale ? "saleReturn" : "purchaseReturn"]: table(returns),
    [sale ? "customer" : "supplier"]: partyTable,
  };
  const recalc = () =>
    sale
      ? recalculateCustomerBalance(tx, 1)
      : recalculateSupplierBalance(tx, 1);

  const api = {
    tx,
    docs,
    payments,
    balance: recalc,
    /** Money received on the Payments screen that found no open bill. */
    async advance(amount: number) {
      return tx.payment.create({
        data: {
          amount,
          type: sale ? "receive" : "pay",
          paymentMethod: "CASH",
          [partyKey]: 1,
        },
      });
    },
    async bill(
      total: number,
      o: { cash?: number; advance?: number; status?: string } = {},
    ) {
      const d = await (sale ? tx.sale : tx.purchase).create({
        data: {
          invoiceNumber: `B-${docs.length + 1}`,
          status: o.status || "Completed",
          grandTotal: total,
          paid: 0,
          due: total,
          [partyKey]: 1,
        },
      });
      await api.settle(d.id, { cash: o.cash ?? 0, advance: o.advance });
      return d.id as bigint;
    },
    async settle(id: bigint, o: any) {
      const doc = docs.find((d) => d.id === id);
      if (o.total !== undefined) doc.grandTotal = o.total;
      const returned = active(returns)
        .filter((r) => r[docKey] === id)
        .reduce((s, r) => s + r.totalAmount, 0);
      const paid = await settleDocument(tx, kind, {
        doc,
        payments: await loadDocumentPayments(tx, kind, doc, 1),
        partyId: 1,
        billTotal: doc.grandTotal - returned,
        posted: doc.status === "Completed",
        ...o,
      });
      Object.assign(doc, {
        paid,
        ...derivePaymentState(doc.grandTotal, paid, returned),
      });
    },
    async giveReturn(id: bigint, amount: number, refund = 0) {
      const r = await tx[sale ? "saleReturn" : "purchaseReturn"].create({
        data: { [docKey]: id, totalAmount: amount },
      });
      if (refund)
        await tx.payment.create({
          data: {
            amount: refund,
            type: sale ? "pay" : "receive",
            paymentMethod: "CASH",
            referenceNumber: `R-${r.id}`,
            [partyKey]: 1,
          },
        });
      await api.settle(id, { refunded: refund });
      return () => {
        returns.find((x) => x.id === r.id).deletedAt = new Date();
        for (const p of payments)
          if (p.referenceNumber === `R-${r.id}`) p.deletedAt = new Date();
      };
    },
    cash: () =>
      active(payments).reduce(
        (s, p) =>
          s + (p.type === (sale ? "receive" : "pay") ? p.amount : -p.amount),
        0,
      ),
    applied: (id: bigint) =>
      active(links)
        .filter((l) => l[docKey] === id)
        .reduce((s, l) => s + l.allocatedAmount, 0),
    due: (id: bigint) => docs.find((d) => d.id === id).due,
  };
  return api;
}

describe.each<PartyKind>(["sale", "purchase"])("settling a %s", (kind) => {
  let db: ReturnType<typeof memoryDb>;
  beforeEach(() => {
    db = memoryDb(kind);
  });

  it("an advance the ledger does not have is not used and creates no money", async () => {
    await db.bill(500, { cash: 500 });
    const b = await db.bill(300, { cash: 0, advance: 300 });
    expect(await db.balance()).toBe(300);
    expect(db.due(b)).toBe(300);
    expect(db.cash()).toBe(500);
  });

  it("a real advance is used up to the bill and the rest stays", async () => {
    await db.advance(1000);
    const b = await db.bill(300, { advance: 1000 });
    expect(await db.balance()).toBe(-700);
    expect(db.due(b)).toBe(0);
    expect(db.cash()).toBe(1000);
  });

  it("one payment linked twice to a bill is counted once", async () => {
    const b = await db.bill(300, { cash: 300 });
    const link = db.tx[kind === "sale" ? "salePayment" : "purchasePayment"];
    const [first] = await link.findMany();
    await link.update({
      where: { id: first.id },
      data: { allocatedAmount: 30 },
    });
    const { payment, id, ...same } = first;
    await link.create({ data: { ...same, allocatedAmount: 270 } });
    await db.settle(b, { total: 30, cash: 300 });
    expect(db.cash()).toBe(300);
    expect(await db.balance()).toBe(-270);
    expect(db.applied(b)).toBe(30);
  });

  it("an advance that is not asked for is left alone", async () => {
    await db.advance(500);
    const b = await db.bill(300);
    expect(db.due(b)).toBe(300);
    expect(await db.balance()).toBe(-200);
  });

  it("cash beyond the bill pays the oldest open bill", async () => {
    const a = await db.bill(500);
    const b = await db.bill(300, { cash: 700 });
    expect(db.due(b)).toBe(0);
    expect(db.due(a)).toBe(100);
    expect(await db.balance()).toBe(100);
  });

  it("more cash than the bill needs is never applied to it twice", async () => {
    const b = await db.bill(400, { cash: 170 });
    await db.settle(b, { cash: 590 });
    expect(db.docs[0].paid).toBe(400);
    expect(db.applied(b)).toBe(400);
    expect(await db.balance()).toBe(-190);
  });

  it("taking that cash back reopens the older bill first", async () => {
    const a = await db.bill(500);
    const b = await db.bill(300, { cash: 800 });
    await db.settle(b, { cash: 300 });
    expect(db.due(b)).toBe(0);
    expect(db.due(a)).toBe(500);
    expect(db.cash()).toBe(300);
  });

  it("settling again without a change moves nothing", async () => {
    const a = await db.bill(500);
    const b = await db.bill(300, { cash: 800 });
    await db.settle(b, {});
    await db.settle(b, { cash: 800 });
    expect([db.due(a), db.due(b), db.cash()]).toEqual([0, 0, 800]);
  });

  it("a lower total frees money, a higher total uses it again", async () => {
    await db.advance(1000);
    const b = await db.bill(300, { advance: 1000 });
    await db.settle(b, { total: 100, advance: 100 });
    expect(db.docs[0].paid).toBe(100);
    await db.settle(b, { total: 500, advance: 500 });
    expect(db.docs[0].paid).toBe(500);
    expect(await db.balance()).toBe(-500);
    expect(db.cash()).toBe(1000);
  });

  it("credit from a return can pay the next bill", async () => {
    const a = await db.bill(500, { cash: 500 });
    await db.giveReturn(a, 200);
    const b = await db.bill(300, { advance: 200 });
    expect(db.due(b)).toBe(100);
    expect(await db.balance()).toBe(100);
    expect(db.cash()).toBe(500);
  });

  it("a return refunded in cash leaves no credit", async () => {
    const open = await db.bill(100);
    const a = await db.bill(500, { cash: 500 });
    await db.giveReturn(a, 200, 200);
    expect(db.due(open)).toBe(100);
    const b = await db.bill(300, { advance: 200 });
    expect(db.due(b)).toBe(300);
    expect(await db.balance()).toBe(400);
  });

  it("deleting a return makes the bill paid again from the credit it had given", async () => {
    const a = await db.bill(500, { cash: 0 });
    await db.settle(a, { cash: 500 });
    const undo = await db.giveReturn(a, 200);
    undo();
    await db.settle(a, {});
    await payFromFreeCredit(db.tx, kind, 1, a, 200);
    expect(db.due(a)).toBe(0);
    expect(await db.balance()).toBe(0);
  });

  it("cash taken with the bill is not mistaken for the advance", async () => {
    await db.bill(300, { cash: 100, status: "Pending" });
    const b = await db.bill(300, { cash: 200, advance: 100 });
    expect(db.due(b)).toBe(0);
    expect(db.applied(b)).toBe(300);
    expect(db.docs[0].paid).toBe(0);
    expect(await db.balance()).toBe(0);
  });

  it("a previous due corrected downwards closes the old bills, upwards reopens them", async () => {
    const db = memoryDb(kind);
    await db.bill(500);
    await db.bill(300);
    const correct = (amount: number) =>
      recordBalanceAdjustment(db.tx, kind, {
        doc: db.docs[1],
        partyId: 1,
        amount,
      });

    await correct(-500); // "previous due is 0"
    expect(await db.balance()).toBe(300);
    expect(db.docs[0]).toMatchObject({ due: 0, paid: 500 });
    expect(db.docs[1].due).toBe(300);

    await correct(200); // "no, it is 200"
    expect(await db.balance()).toBe(500);
    expect(db.docs[0].due).toBe(200);
  });

  it("a deposit on a pending bill can be used as advance and leaves that bill", async () => {
    const pending = await db.bill(300, { cash: 100, status: "Pending" });
    const b = await db.bill(300, { advance: 100 });
    expect(db.due(b)).toBe(200);
    expect(db.docs.find((d) => d.id === pending).paid).toBe(0);
    expect(await db.balance()).toBe(200);
  });
});

describe("cash of an edited bill when the app sends only `paid`", () => {
  const base = {
    kind: "sale" as PartyKind,
    documentCreatedAt: new Date("2026-12-02"),
    partyChanged: false,
  };
  const pay = (amount: number, day: string, extra: any = {}) => ({
    amount,
    paymentMethod: "CASH",
    createdAt: new Date(day),
    ...extra,
  });
  const own = (amount: number) => ({
    own: [{ payment: pay(amount, "2026-12-02"), link: null }],
    others: [] as any[],
  });

  it("sent back untouched means unchanged, also when the cash paid older bills too", () => {
    const payments = own(800);
    expect(cashOf(payments)).toBe(800);
    for (const paid of [300, 800])
      expect(
        resolveEditedCash({
          ...base,
          paid,
          storedPaid: 300,
          payments,
          advanceClaim: 0,
          storedAdvanceClaim: 0,
        }),
      ).toBeUndefined();
  });

  it("an advance used on the bill is never counted as cash", () => {
    const others = [{ allocatedAmount: 300, payment: pay(1000, "2026-12-01") }];
    expect(
      resolveEditedCash({
        ...base,
        paid: 500,
        storedPaid: 300,
        payments: { own: [], others },
        advanceClaim: 500,
        storedAdvanceClaim: 300,
      }),
    ).toBe(0);
  });

  it("paid cannot drop below a later receipt recorded elsewhere", () => {
    const others = [{ allocatedAmount: 200, payment: pay(200, "2026-12-05") }];
    expect(() =>
      resolveEditedCash({
        ...base,
        paid: 100,
        storedPaid: 200,
        payments: { own: [], others },
        advanceClaim: 0,
        storedAdvanceClaim: 0,
      }),
    ).toThrow(/other payments/);
  });

  it("`cashReceived` from the app is used as it is", () => {
    expect(
      resolveEditedCash({
        ...base,
        cashReceived: 250,
        paid: 999,
        storedPaid: 300,
        payments: own(300),
        advanceClaim: 0,
        storedAdvanceClaim: 0,
      }),
    ).toBe(250);
  });
});

describe("a supplier uses the same bill number again next year", () => {
  it.each([true, false])(
    "each bill keeps its own payment (older payment names its bill: %s)",
    async (named) => {
      const db = memoryDb("purchase");
      const old = await db.bill(500, { cash: 200 });
      if (!named) db.payments[0].purchaseId = null;
      const fresh = await db.bill(900);
      Object.assign(db.docs[1], { invoiceNumber: db.docs[0].invoiceNumber });
      await db.settle(fresh, { cash: 300 });

      const cash = async (doc: any) =>
        cashOf(await loadDocumentPayments(db.tx, "purchase", doc, 1));
      expect(await cash(db.docs[0])).toBe(200);
      expect(await cash(db.docs[1])).toBe(300);
      expect([db.due(old), db.due(fresh)]).toEqual([300, 600]);

      // Taking the new bill's cash back leaves last year's payment alone
      await db.settle(fresh, { cash: 0 });
      expect(await cash(db.docs[0])).toBe(200);
      expect([db.due(old), db.due(fresh)]).toEqual([300, 900]);
      expect(await db.balance()).toBe(1200);
    },
  );
});

describe("the day of money that comes with a bill (HT-28)", () => {
  beforeAll(() =>
    jest.useFakeTimers({ now: new Date(2026, 3, 2, 11, 30), doNotFake: [] }),
  );
  afterAll(() => jest.useRealTimers());

  it("a late bill gives its own day, a bill of today the time of entry", () => {
    const march = new Date(2026, 2, 30, 17, 30);
    expect(moneyDate(march)).toEqual(march);
    expect(moneyDate(new Date(2026, 3, 2, 5, 30))).toEqual(new Date());
    expect(moneyDate(undefined)).toEqual(new Date());
  });

  it("another bill date takes along the cash of that day only", async () => {
    const today = new Date(2026, 3, 2, 9);
    const march = new Date(2026, 2, 30, 5, 30);
    const update = jest.fn();
    const tx = { payment: { update }, setting: { findFirst: jest.fn() } };
    const payments: any = {
      own: [
        { payment: { id: 1n, paymentDate: today }, link: null },
        { payment: { id: 2n, paymentDate: new Date(2026, 2, 31) }, link: null },
      ],
      others: [{ payment: { id: 3n, paymentDate: today } }],
    };
    await moveBillMoney(tx, payments, today, undefined);
    await moveBillMoney(tx, payments, today, new Date(2026, 3, 2, 17));
    expect(update).not.toHaveBeenCalled();
    await moveBillMoney(tx, payments, today, march);
    expect(
      update.mock.calls.map(([a]) => [a.where.id, a.data.paymentDate]),
    ).toEqual([[1n, march]]);
  });
});
