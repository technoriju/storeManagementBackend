import { stockOnDay } from "./stock-on-day.helper";
import {
  reverseAverageCost,
  round4,
  updateAverageCost,
} from "./stock-ledger.helper";

/** One product, one or two warehouses; movements in the order they were typed in. */
function makeDb(data: any = {}) {
  let id = 0n;
  const moves = (data.moves || []).map((m: any) => ({
    id: ++id,
    productId: 1n,
    warehouseId: 1,
    unitCost: null,
    referenceId: null,
    createdAt: new Date("2026-04-20T10:00:00"),
    ...m,
  }));
  const now = new Map<number, number>();
  for (const m of moves)
    now.set(m.warehouseId, (now.get(m.warehouseId) || 0) + m.baseQuantity);
  const rows = (list: any[] = []) => ({ findMany: jest.fn(async () => list) });
  return {
    stockTransaction: rows(moves),
    stockBalance: rows(
      data.balances ||
        [...now].map(([warehouseId, quantity]) => ({
          productId: 1n,
          warehouseId,
          quantity,
        })),
    ),
    product: rows([
      {
        id: 1n,
        purchasePrice: data.price ?? 100,
        openingCost: data.openingCost ?? null,
      },
    ]),
    sale: rows(data.sales),
    purchase: rows(data.purchases),
    saleReturn: rows(data.saleReturns),
    purchaseReturn: rows(data.purchaseReturns),
    stockTransfer: rows(data.transfers),
  };
}
const day = (d: string) => new Date(`${d}T12:00:00`);
const until = new Date(2026, 2, 31, 23, 59, 59, 999);
const line = (quantity: number, total: number, taxAmount = 0) => ({
  productId: 1n,
  quantity,
  baseQuantity: quantity,
  total,
  taxAmount,
});
const stockOn = async (data: any, date = until) => {
  const s = (await stockOnDay(makeDb(data), date)).get("1");
  return { quantity: Object.fromEntries(s.quantity), unitCost: s.unitCost };
};

describe("stock of a past day", () => {
  it("counts a bill on its own date, not on the day it was typed in", async () => {
    const data = {
      purchases: [
        {
          id: 5n,
          purchaseDate: day("2026-03-10"),
          items: [line(10, 1180, 180)],
        },
        { id: 6n, purchaseDate: day("2026-04-02"), items: [line(10, 2000)] },
      ],
      sales: [
        { id: 7n, saleDate: day("2026-03-31") },
        { id: 8n, saleDate: day("2026-04-01") },
      ],
      moves: [
        {
          transactionType: "PURCHASE",
          referenceId: "PURCHASE-6",
          baseQuantity: 10,
        },
        { transactionType: "SALE", referenceId: "SALE-8", baseQuantity: -1 },
        // Typed in later with a March date
        {
          transactionType: "PURCHASE",
          referenceId: "PURCHASE-5",
          baseQuantity: 10,
        },
        { transactionType: "SALE", referenceId: "SALE-7", baseQuantity: -3 },
      ],
    };
    // Cost without tax; the purchase of April at 200 has no part in it
    expect(await stockOn(data)).toEqual({ quantity: { 1: 7 }, unitCost: 100 });
  });

  it("an edited bill counts once and a deleted one not at all", async () => {
    const data = {
      purchases: [
        { id: 5n, purchaseDate: day("2026-03-10"), items: [line(4, 400)] },
      ],
      sales: [{ id: 7n, saleDate: day("2026-03-12") }],
      moves: [
        {
          transactionType: "PURCHASE",
          referenceId: "PURCHASE-5",
          baseQuantity: 10,
        },
        {
          transactionType: "PURCHASE_UPDATE_REVERSAL",
          referenceId: "PURCHASE-5",
          baseQuantity: -10,
        },
        {
          transactionType: "PURCHASE_UPDATE",
          referenceId: "PURCHASE-5",
          baseQuantity: 4,
        },
        { transactionType: "SALE", referenceId: "SALE-7", baseQuantity: -1 },
        {
          transactionType: "SALE_CANCELLED",
          referenceId: "SALE-7",
          baseQuantity: 1,
        },
      ],
    };
    expect(await stockOn(data)).toEqual({ quantity: { 1: 4 }, unitCost: 100 });
  });

  it("a deleted bill leaves nothing behind, also between the bill and its return", async () => {
    const data = {
      sales: [{ id: 7n, saleDate: day("2026-03-12") }],
      saleReturns: [
        {
          id: 3n,
          returnDate: day("2026-04-05"),
          sale: { saleDate: day("2026-03-12"), deletedAt: day("2026-04-10") },
        },
      ],
      moves: [
        { transactionType: "SALE", referenceId: "SALE-7", baseQuantity: -5 },
        {
          transactionType: "SALE_RETURN",
          referenceId: "SALE-RETURN-3",
          baseQuantity: 2,
        },
        {
          transactionType: "SALE_CANCELLED",
          referenceId: "SALE-7",
          baseQuantity: 3,
        },
      ],
    };
    expect((await stockOn(data)).quantity).toEqual({ 1: 0 });
  });

  it("goods moved to another warehouse stay in stock at the same cost", async () => {
    const data = {
      transfers: [{ id: 2n, transferDate: day("2026-03-20") }],
      moves: [
        {
          transactionType: "OPENING_STOCK",
          referenceId: "OPENING-1",
          baseQuantity: 10,
          createdAt: day("2026-03-01"),
        },
        {
          transactionType: "TRANSFER_OUT",
          referenceId: "TRANSFER-2",
          baseQuantity: -4,
        },
        {
          transactionType: "TRANSFER_IN",
          referenceId: "TRANSFER-2",
          baseQuantity: 4,
          warehouseId: 2,
        },
      ],
    };
    expect(await stockOn(data)).toEqual({
      quantity: { 1: 6, 2: 4 },
      unitCost: 100,
    });
  });

  it("a correction counts on the day it was made, also when its reason looks like a bill", async () => {
    const data = {
      sales: [{ id: 7n, saleDate: day("2026-03-12") }],
      moves: [
        {
          transactionType: "ADJUSTMENT_ADD",
          referenceId: "SALE-7",
          baseQuantity: 5,
        },
      ],
    };
    expect((await stockOn(data)).quantity).toEqual({ 1: 0 });
  });

  it("stock without recorded movements was there from the beginning", async () => {
    const balances = [{ productId: 1n, warehouseId: 1, quantity: 12 }];
    const moves = [
      {
        transactionType: "ADJUSTMENT_ADD",
        referenceId: "count",
        baseQuantity: 2,
      },
    ];
    expect((await stockOn({ balances, moves })).quantity).toEqual({ 1: 10 });
  });

  it("gives the average that was kept while the entries were made", async () => {
    const state = {
      averageCost: null as number | null,
      openingCost: null as number | null,
      onHand: 0,
    };
    const tx = {
      product: {
        findUnique: async () => ({
          averageCost: state.averageCost,
          purchasePrice: 90,
        }),
        update: async ({ data }: any) => Object.assign(state, data),
      },
      stockBalance: { findMany: async () => [{ quantity: state.onHand }] },
    };
    const moves: any[] = [];
    const purchases: any[] = [];
    const move = (
      transactionType: string,
      referenceId: string,
      baseQuantity: number,
      more = {},
    ) => {
      moves.push({
        transactionType,
        referenceId,
        baseQuantity,
        createdAt: day("2026-03-05"),
        ...more,
      });
      state.onHand = round4(state.onHand + baseQuantity);
    };
    const buy = async (id: bigint, quantity: number, total: number) => {
      await updateAverageCost(tx, 1n, quantity, total);
      purchases.push({
        id,
        purchaseDate: day("2026-03-05"),
        items: [line(quantity, total)],
      });
      move("PURCHASE", `PURCHASE-${id}`, quantity);
    };
    move("OPENING_STOCK", "OPENING-1", 7);
    await buy(1n, 3, 333);
    move("SALE", "SALE-1", -4);
    await buy(2n, 9.5, 1234.56);
    await updateAverageCost(tx, 1n, 2, 2 * 140);
    move("ADD_STOCK", "found", 2, { unitCost: 140 });
    await reverseAverageCost(tx, 1n, 1, 333 / 3);
    move("PURCHASE_RETURN", "PURCHASE-RETURN-1", -1);
    const purchaseReturns = [
      {
        id: 1n,
        returnDate: day("2026-03-05"),
        purchaseId: 1n,
        purchase: { purchaseDate: day("2026-03-05"), deletedAt: null as any },
      },
    ];
    expect(state.openingCost).toBe(90);

    const result = await stockOn({
      moves,
      purchases,
      purchaseReturns,
      sales: [{ id: 1n, saleDate: day("2026-03-05") }],
      // The price was changed after the first purchase: the opening stock keeps its own
      price: 500,
      openingCost: state.openingCost,
    });
    expect(result).toEqual({
      quantity: { 1: state.onHand },
      unitCost: state.averageCost,
    });
  });
});
