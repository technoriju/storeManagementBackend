import { BadRequestException, ConflictException, Logger } from "@nestjs/common";

/**
 * Shared stock helpers used by sales, purchases and returns.
 *
 * Why this exists
 *  - The previous code read StockBalance, calculated the new quantity in JS and wrote the
 *    absolute value back. Two concurrent requests could overwrite each other (lost update).
 *    Here every movement is an atomic `increment` executed by the database.
 *  - Optional strict mode (env STRICT_STOCK=true) refuses movements that would make stock negative.
 */

/** A document moves stock only while it is in a "stocked" status. */
export function isStockedStatus(status?: string | null): boolean {
  const s = String(status ?? "COMPLETED")
    .trim()
    .toUpperCase();
  return s === "COMPLETED" || s === "RECEIVED";
}

export function isCancelledStatus(status?: string | null): boolean {
  return (
    String(status ?? "")
      .trim()
      .toUpperCase() === "CANCELLED"
  );
}

export function strictStockEnabled(): boolean {
  return (
    String(process.env.STRICT_STOCK ?? "")
      .trim()
      .toLowerCase() === "true"
  );
}

export function round4(n: number): number {
  return Number(Number(n).toFixed(4));
}

export interface StockDeltaInput {
  productId: bigint;
  warehouseId: number;
  /** positive = stock in, negative = stock out (base unit) */
  delta: number;
  /** when true a movement that would take the balance below zero throws 409 */
  strict?: boolean;
}

export async function applyStockDelta(
  tx: any,
  input: StockDeltaInput,
): Promise<void> {
  const { productId, warehouseId } = input;
  const delta = round4(input.delta);
  if (!delta) return;
  const strict = Boolean(input.strict) && delta < 0;

  const where: any = { productId, warehouseId };
  if (strict) where.quantity = { gte: -delta };

  const updated = await tx.stockBalance.updateMany({
    where,
    data: { quantity: { increment: delta } },
  });
  if (updated && updated.count > 0) {
    if (delta < 0 && !strict) await warnIfNegative(tx, productId, warehouseId);
    return;
  }

  if (strict) {
    // Either no balance row exists or it holds less than required.
    throw new ConflictException(
      `Insufficient stock for product ${productId.toString()} in warehouse ${warehouseId}`,
    );
  }

  try {
    await tx.stockBalance.create({
      data: { productId, warehouseId, quantity: delta },
    });
  } catch (err: any) {
    // Another request created the row between our update and create: retry the atomic update once.
    if (err?.code === "P2002") {
      await tx.stockBalance.updateMany({
        where: { productId, warehouseId },
        data: { quantity: { increment: delta } },
      });
      return;
    }
    throw err;
  }
}

const stockLogger = new Logger("StockLedger");

/** Non-strict mode allows overselling; make every oversell visible in the logs (audit SAL-09). */
async function warnIfNegative(
  tx: any,
  productId: bigint,
  warehouseId: number,
): Promise<void> {
  try {
    const bal = await tx.stockBalance.findFirst?.({
      where: { productId, warehouseId },
    });
    if (bal && Number(bal.quantity) < 0) {
      stockLogger.warn(
        `Oversell: product ${productId.toString()} in warehouse ${warehouseId} is now ${Number(bal.quantity)} (STRICT_STOCK is off)`,
      );
    }
  } catch (_) {
    // logging only
  }
}

/** The warehouse used when nothing names one: marked as default, else the oldest active one. */
export function findDefaultWarehouse(tx: any): Promise<any> {
  return tx.warehouse.findFirst({
    where: { deletedAt: null },
    orderBy: [{ isDefault: "desc" }, { id: "asc" }],
  });
}

/** Resolve the warehouse for a document; never silently picks a hard-coded id. */
export async function resolveWarehouseId(
  tx: any,
  preferred?: number | null,
): Promise<number | null> {
  if (preferred) return preferred;
  const wh =
    (await findDefaultWarehouse(tx)) || (await tx.warehouse.findFirst());
  return wh ? wh.id : null;
}

// ---------------------------------------------------------------------------
// Units (audit SAL-04)
//
// Stock is held in the BASE unit (e.g. Box), as entered by Add Stock / Recount and shown by the
// app. A base-unit line moves quantity x 1; a sub-unit line (e.g. Packet, 90 per Box) moves
// quantity / product.conversionRate (4 decimals).
// The product's conversionRate on the server is authoritative - the client value is ignored.
// Every new document line stores the exact `baseQuantity` it moved, so reversals and returns
// undo exactly that amount. Legacy rows (baseQuantity = null) fall back to the old formula.
// ---------------------------------------------------------------------------

export interface ResolvedLineUnit {
  productUnitId: bigint | null;
  unitId: number;
  unitType: "base" | "sub";
  conversionRate: number;
  factor: number;
  baseQuantity: number;
}

export function productConversionRate(product: any): number {
  const cr = Number(product?.conversionRate ?? 1);
  return cr > 0 ? cr : 1;
}

/**
 * Resolve how much stock (base unit) a document line moves. Never creates ProductUnit rows.
 * Throws BadRequestException when the line references a unit of another product.
 */
export function resolveLineUnit(product: any, item: any): ResolvedLineUnit {
  const cr = productConversionRate(product);
  const units: any[] = (product?.productUnits || []).filter(
    (u: any) => !u.deletedAt,
  );
  const baseUnitId: number = product?.baseUnitId ?? 1;
  // product.subUnitId points to the SubUnit table, not Unit: a ProductUnit is the sub unit
  // when its unit is not the base unit.
  const isBasePu = (u: any) => u.unitId === baseUnitId;

  let pu: any = null;
  if (
    item?.productUnitId !== undefined &&
    item?.productUnitId !== null &&
    item?.productUnitId !== ""
  ) {
    const wanted = String(item.productUnitId);
    pu = units.find((u) => String(u.id) === wanted) || null;
    if (!pu) {
      throw new BadRequestException(
        `Unit ${wanted} does not belong to product ${String(product?.id)}`,
      );
    }
  }

  let unitType: "base" | "sub";
  if (item?.unitType === "base" || item?.unitType === "sub") {
    unitType = item.unitType;
  } else if (pu) {
    unitType = isBasePu(pu) ? "base" : "sub";
  } else {
    unitType = "base";
  }

  const factor = unitType === "base" ? 1 : 1 / cr;
  // A unit id that contradicts the unit type (the app sends the Box unit with unitType "sub")
  // is replaced by the product's unit of that type, so the line records the unit it was sold in.
  if (pu && isBasePu(pu) !== (unitType === "base")) pu = null;
  if (!pu) {
    pu =
      (unitType === "sub" ? units.find((u) => !isBasePu(u)) : null) ||
      units.find(isBasePu) ||
      null;
  }

  const qty = Number(item?.quantity);
  if (!(qty > 0))
    throw new BadRequestException("Item quantity must be greater than zero");

  return {
    productUnitId: pu ? BigInt(pu.id) : null,
    unitId: pu?.unitId ?? baseUnitId,
    unitType,
    conversionRate: cr,
    factor,
    baseQuantity: round4(unitType === "base" ? qty : qty / cr),
  };
}

/** Stock quantity a stored line moved. New rows store it; legacy rows used the ProductUnit factor. */
export function lineBaseQuantity(item: any): number {
  if (item?.baseQuantity !== undefined && item?.baseQuantity !== null)
    return Number(item.baseQuantity);
  // Legacy sub-unit lines often reference the base ProductUnit (factor 1): use the line's own rate
  if (item?.unitType === "sub" && Number(item?.conversionRate) > 0)
    return round4(Number(item?.quantity || 0) / Number(item.conversionRate));
  const f = item?.productUnit?.conversionFactor
    ? Number(item.productUnit.conversionFactor)
    : 1;
  return round4(Number(item?.quantity || 0) * f);
}

// ---------------------------------------------------------------------------
// Document status (audit SAL-08): one vocabulary, one "posted" rule for stock, ledger and reports
// ---------------------------------------------------------------------------

const SALE_STATUSES = ["Completed", "Pending", "Ordered", "Draft", "Cancelled"];
const PURCHASE_STATUSES = [
  "Received",
  "Completed",
  "Pending",
  "Ordered",
  "Draft",
  "Cancelled",
];

/** Canonical status (title case as stored today). Unknown values are rejected. */
export function normalizeStatus(
  status: string | undefined | null,
  kind: "sale" | "purchase",
): string {
  const allowed = kind === "sale" ? SALE_STATUSES : PURCHASE_STATUSES;
  if (status === undefined || status === null || String(status).trim() === "") {
    return kind === "sale" ? "Completed" : "Received";
  }
  const s = String(status).trim().toLowerCase();
  const match = allowed.find((a) => a.toLowerCase() === s);
  if (!match) {
    throw new BadRequestException(
      `Invalid ${kind} status '${status}'. Allowed: ${allowed.join(", ")}`,
    );
  }
  return match;
}

/** Prisma filter for documents that count as posted (moved stock / count in ledgers and reports). */
export const POSTED_STATUS_VALUES = [
  "Completed",
  "COMPLETED",
  "completed",
  "Received",
  "RECEIVED",
  "received",
];

/**
 * Warehouse for a new document (audit SAL-05): an id that was sent must exist and be active;
 * when none was sent the first active warehouse is used (null if none exists).
 */
/**
 * Locks one Sale / Purchase row (SELECT ... FOR UPDATE) for the rest of the transaction, then
 * loads it. Run it first in the transaction so the load sees what a concurrent writer committed.
 */
export async function lockAndReload<T>(
  tx: any,
  table: "Sale" | "Purchase",
  id: bigint,
  load: () => Promise<T>,
): Promise<T> {
  if (typeof tx.$queryRawUnsafe === "function") {
    await tx.$queryRawUnsafe(
      `SELECT id FROM \`${table}\` WHERE id = ? FOR UPDATE`,
      id,
    );
  }
  return load();
}

export async function requireWarehouseId(
  tx: any,
  requested?: number | string | null,
): Promise<number | null> {
  if (
    requested !== undefined &&
    requested !== null &&
    requested !== "" &&
    Number(requested) > 0
  ) {
    const wh = await tx.warehouse.findUnique({
      where: { id: Number(requested) },
    });
    if (!wh || wh.deletedAt)
      throw new BadRequestException(`Warehouse ${requested} not found`);
    return wh.id;
  }
  const def = await findDefaultWarehouse(tx);
  return def ? def.id : null;
}

/** Attach `productUnit` to rows that only carry productUnitId (return items have no relation). */
export async function attachProductUnits<
  T extends { productUnitId?: bigint | null },
>(tx: any, rows: T[]): Promise<Array<T & { productUnit: any }>> {
  const ids = Array.from(
    new Set(
      rows.filter((r) => r.productUnitId).map((r) => String(r.productUnitId)),
    ),
  );
  const pus =
    ids.length && tx.productUnit?.findMany
      ? await tx.productUnit.findMany({
          where: { id: { in: ids.map((i) => BigInt(i)) } },
        })
      : [];
  const byId = new Map<string, any>(
    (pus as any[]).map((p) => [String(p.id), p]),
  );
  return rows.map((r) => ({
    ...r,
    productUnit: r.productUnitId
      ? (byId.get(String(r.productUnitId)) ?? null)
      : null,
  }));
}

/**
 * Cost of one stock unit: the average cost, or the product's own purchase price while nothing has
 * been bought through a purchase yet (opening stock). null = not known.
 */
export function stockUnitCost(product: any): number | null {
  if (product?.averageCost !== null && product?.averageCost !== undefined)
    return Number(product.averageCost);
  return Number(product?.purchasePrice) > 0
    ? Number(product.purchasePrice)
    : null;
}

/** Weighted average after `baseQty` units came in at `unitCost`. Stock below zero counts as none. */
export function averageAfterIn(
  onHand: number,
  oldAvg: number | null,
  baseQty: number,
  unitCost: number,
): number {
  const before = Math.max(0, onHand);
  const newAvg =
    oldAvg === null || before === 0
      ? unitCost
      : (before * oldAvg + baseQty * unitCost) / (before + baseQty);
  return Number(newAvg.toFixed(4));
}

/** Weighted average after `baseQty` units that came in at `unitCost` were taken out again. */
export function averageAfterOut(
  onHand: number,
  oldAvg: number,
  baseQty: number,
  unitCost: number,
): number {
  const before = Math.max(0, onHand);
  const remaining = before - baseQty;
  if (!(remaining > 0)) return oldAvg;
  const newAvg = (before * oldAvg - baseQty * unitCost) / remaining;
  if (!Number.isFinite(newAvg) || newAvg < 0) return oldAvg;
  return Number(newAvg.toFixed(4));
}

/**
 * Net cost per stock unit of each product on the original purchase:
 * sum(total - tax) / sum(base qty). The same value receiveLine added to the
 * weighted average, so a return takes out exactly what the purchase put in (audit RA-07).
 */
export function purchaseCostPerBase(lines: any[]): Map<string, number> {
  const qty = new Map<string, number>();
  const cost = new Map<string, number>();
  for (const l of lines || []) {
    const k = l.productId.toString();
    qty.set(k, (qty.get(k) || 0) + lineBaseQuantity(l));
    cost.set(
      k,
      (cost.get(k) || 0) +
        Math.max(0, Number(l.total || 0) - Number(l.taxAmount || 0)),
    );
  }
  const out = new Map<string, number>();
  for (const [k, q] of qty) if (q > 0) out.set(k, (cost.get(k) || 0) / q);
  return out;
}

/**
 * Weighted average cost per stock unit (audit PUR-02). Call BEFORE the stock-in is applied.
 * lineNetCost = line total excluding tax (what the goods cost), baseQty = stock units received.
 * Negative on-hand stock is treated as zero so an oversold product does not distort the average.
 */
export async function updateAverageCost(
  tx: any,
  productId: bigint,
  baseQty: number,
  lineNetCost: number,
): Promise<void> {
  if (!(baseQty > 0) || !(lineNetCost >= 0) || !tx.product?.findUnique) return;
  const product = await tx.product.findUnique({
    where: { id: productId },
    select: { averageCost: true, purchasePrice: true },
  });
  const balances = tx.stockBalance?.findMany
    ? await tx.stockBalance.findMany({ where: { productId } })
    : [];
  const onHand = (balances || []).reduce(
    (s: number, b: any) => s + Number(b.quantity || 0),
    0,
  );
  const oldAvg = stockUnitCost(product);
  // The first purchase: the cost of the stock before it is needed for the stock of a past day
  const isFirst =
    product?.averageCost === null || product?.averageCost === undefined;
  await tx.product.update({
    where: { id: productId },
    data: {
      averageCost: averageAfterIn(
        onHand,
        oldAvg,
        baseQty,
        lineNetCost / baseQty,
      ),
      ...(isFirst && oldAvg !== null ? { openingCost: oldAvg } : {}),
    },
  });
}

/**
 * Inverse of updateAverageCost for a purchase line that is taken back out of stock
 * (purchase delete, cancel, edit reversal, warehouse move). Call BEFORE the stock-out.
 * Removes baseQty units valued at the line's own unit cost from the weighted average:
 *   newAvg = (onHand * avg - baseQty * unitCost) / (onHand - baseQty)
 * The average is left unchanged when nothing would remain on hand, or when the result
 * is not a valid cost (goods from this line were already sold at the old average).
 */
export async function reverseAverageCost(
  tx: any,
  productId: bigint,
  baseQty: number,
  unitCost: number,
): Promise<void> {
  if (!(baseQty > 0) || !(unitCost >= 0) || !tx.product?.findUnique) return;
  const product = await tx.product.findUnique({
    where: { id: productId },
    select: { averageCost: true },
  });
  if (product?.averageCost === null || product?.averageCost === undefined)
    return;
  const oldAvg = Number(product.averageCost);
  const balances = tx.stockBalance?.findMany
    ? await tx.stockBalance.findMany({ where: { productId } })
    : [];
  const onHand = (balances || []).reduce(
    (s: number, b: any) => s + Number(b.quantity || 0),
    0,
  );
  const newAvg = averageAfterOut(onHand, oldAvg, baseQty, unitCost);
  if (newAvg === oldAvg) return;
  await tx.product.update({
    where: { id: productId },
    data: { averageCost: newAvg },
  });
}
