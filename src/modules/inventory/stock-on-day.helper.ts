import {
  averageAfterIn,
  averageAfterOut,
  purchaseCostPerBase,
  round4,
  stockUnitCost,
} from "./stock-ledger.helper";

export interface DayStock {
  /** Stock units by warehouse id */
  quantity: Map<number, number>;
  /** Average cost of one stock unit; null = not known */
  unitCost: number | null;
}

/** Movements typed in by hand: they count on the day they were made, whatever their reference says. */
const BY_HAND = /^(OPENING_STOCK|ADD_STOCK|ADJUSTMENT_)/;

interface Movement {
  id: bigint;
  day: Date;
  quantity: Map<number, number>;
  /** Cost of one unit that came in (purchase, Add Stock) or went back (purchase return) */
  unitCost?: number;
}

/**
 * Stock and average cost of every product at the end of a past day.
 *
 * A stock movement only knows when it was typed in. Here the movements of one bill count on the date
 * of the bill, as in the reports, so a March bill entered in April belongs to the stock of 31 March.
 * The average cost is built up again with the rules that keep Product.averageCost. Only entries up to
 * that day are used, so the figures of a closed year stay the same.
 */
export async function stockOnDay(
  db: any,
  until: Date,
): Promise<Map<string, DayStock>> {
  const items = {
    where: { deletedAt: null },
    include: { productUnit: true },
  };
  const [
    moves,
    balances,
    products,
    sales,
    purchases,
    saleReturns,
    purchaseReturns,
    transfers,
  ] = await Promise.all([
    db.stockTransaction.findMany({
      where: { deletedAt: null, warehouseId: { not: null } },
      select: {
        id: true,
        productId: true,
        warehouseId: true,
        transactionType: true,
        referenceId: true,
        baseQuantity: true,
        unitCost: true,
        createdAt: true,
      },
      orderBy: { id: "asc" },
    }),
    db.stockBalance.findMany({
      select: { productId: true, warehouseId: true, quantity: true },
    }),
    db.product.findMany({
      select: { id: true, purchasePrice: true, openingCost: true },
    }),
    db.sale.findMany({ select: { id: true, saleDate: true } }),
    db.purchase.findMany({ select: { id: true, purchaseDate: true, items } }),
    db.saleReturn.findMany({
      select: {
        id: true,
        returnDate: true,
        sale: { select: { saleDate: true, deletedAt: true } },
      },
    }),
    db.purchaseReturn.findMany({
      select: {
        id: true,
        returnDate: true,
        purchaseId: true,
        purchase: { select: { purchaseDate: true, deletedAt: true } },
      },
    }),
    db.stockTransfer.findMany({ select: { id: true, transferDate: true } }),
  ]);

  const dayOf = new Map<string, Date>();
  const costOf = new Map<string, Map<string, number>>();
  for (const s of sales) dayOf.set(`SALE-${s.id}`, s.saleDate);
  for (const t of transfers) dayOf.set(`TRANSFER-${t.id}`, t.transferDate);
  for (const p of purchases) {
    dayOf.set(`PURCHASE-${p.id}`, p.purchaseDate);
    costOf.set(`PURCHASE-${p.id}`, purchaseCostPerBase(p.items));
  }
  // Deleting a bill takes back only what was not returned, so its returns count with the bill
  for (const r of saleReturns)
    dayOf.set(
      `SALE-RETURN-${r.id}`,
      r.sale?.deletedAt ? r.sale.saleDate : r.returnDate,
    );
  for (const r of purchaseReturns) {
    const ref = `PURCHASE-RETURN-${r.id}`;
    dayOf.set(
      ref,
      r.purchase?.deletedAt ? r.purchase.purchaseDate : r.returnDate,
    );
    const cost = costOf.get(`PURCHASE-${r.purchaseId}`);
    if (cost) costOf.set(ref, cost);
  }

  // All movements of one bill together: an edited bill has its old and new lines, a deleted one ends at 0
  const byProduct = new Map<string, Map<string, Movement>>();
  const explained = new Map<string, number>();
  for (const m of moves) {
    const product = String(m.productId);
    const quantity = Number(m.baseQuantity);
    const place = `${product}:${m.warehouseId}`;
    explained.set(place, (explained.get(place) || 0) + quantity);

    const billDay = BY_HAND.test(m.transactionType)
      ? undefined
      : dayOf.get(m.referenceId);
    const key = billDay ? m.referenceId : `#${m.id}`;
    const own = byProduct.get(product) || new Map<string, Movement>();
    byProduct.set(product, own);
    const movement = own.get(key) || {
      id: m.id,
      day: billDay || m.createdAt,
      quantity: new Map<number, number>(),
      unitCost: billDay
        ? costOf.get(key)?.get(product)
        : m.unitCost === null || m.unitCost === undefined
          ? undefined
          : Number(m.unitCost),
    };
    own.set(key, movement);
    movement.quantity.set(
      m.warehouseId,
      (movement.quantity.get(m.warehouseId) || 0) + quantity,
    );
  }

  const sum = (quantity: Map<number, number>) =>
    round4([...quantity.values()].reduce((a, b) => a + b, 0));
  const result = new Map<string, DayStock>();
  for (const p of products)
    result.set(String(p.id), {
      quantity: new Map(),
      unitCost:
        p.openingCost === null || p.openingCost === undefined
          ? stockUnitCost({ purchasePrice: p.purchasePrice })
          : Number(p.openingCost),
    });
  // Stock from before movements were recorded was there from the beginning
  for (const b of balances) {
    const stock = result.get(String(b.productId));
    const known = explained.get(`${b.productId}:${b.warehouseId}`) || 0;
    stock?.quantity.set(b.warehouseId, round4(Number(b.quantity) - known));
  }

  for (const [product, own] of byProduct) {
    const stock = result.get(product);
    if (!stock) continue;
    const upToDay = [...own.values()]
      .filter((m) => new Date(m.day).getTime() <= until.getTime())
      .map((m) => ({ ...m, on: new Date(m.day).setHours(0, 0, 0, 0) }))
      .sort((a, b) => a.on - b.on || (a.id < b.id ? -1 : 1));
    for (const m of upToDay) {
      const change = sum(m.quantity);
      const onHand = sum(stock.quantity);
      if (m.unitCost !== undefined && change > 0)
        stock.unitCost = averageAfterIn(
          onHand,
          stock.unitCost,
          change,
          m.unitCost,
        );
      else if (
        m.unitCost !== undefined &&
        change < 0 &&
        stock.unitCost !== null
      )
        stock.unitCost = averageAfterOut(
          onHand,
          stock.unitCost,
          -change,
          m.unitCost,
        );
      for (const [warehouse, quantity] of m.quantity)
        stock.quantity.set(
          warehouse,
          round4((stock.quantity.get(warehouse) || 0) + quantity),
        );
    }
  }
  return result;
}
