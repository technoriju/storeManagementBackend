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

/** Resolve the warehouse for a document; never silently picks a hard-coded id. */
export async function resolveWarehouseId(
  tx: any,
  preferred?: number | null,
): Promise<number | null> {
  if (preferred) return preferred;
  const wh =
    (await tx.warehouse.findFirst({ where: { deletedAt: null } })) ||
    (await tx.warehouse.findFirst());
  return wh ? wh.id : null;
}

// ---------------------------------------------------------------------------
// Units (audit SAL-04)
//
// Stock is held in the SMALL unit (e.g. Packet). A line sold or bought in the base/large unit
// (e.g. Box of 90) moves quantity x product.conversionRate; a small-unit line moves quantity x 1.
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
 * Resolve how much stock (small unit) a document line moves. Never creates ProductUnit rows.
 * Throws BadRequestException when the line references a unit of another product.
 */
export function resolveLineUnit(product: any, item: any): ResolvedLineUnit {
  const cr = productConversionRate(product);
  const units: any[] = (product?.productUnits || []).filter(
    (u: any) => !u.deletedAt,
  );
  const baseUnitId: number = product?.baseUnitId ?? 1;
  const subUnitId: number | null =
    product?.subUnitId && product.subUnitId !== baseUnitId
      ? product.subUnitId
      : null;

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
    unitType = subUnitId !== null && pu.unitId === subUnitId ? "sub" : "base";
  } else {
    unitType = "base";
  }

  const factor = unitType === "base" ? cr : 1;
  if (!pu) {
    const targetUnitId =
      unitType === "sub" ? (subUnitId ?? baseUnitId) : baseUnitId;
    pu = units.find((u) => u.unitId === targetUnitId) || null;
  }

  const qty = Number(item?.quantity);
  if (!(qty > 0))
    throw new BadRequestException("Item quantity must be greater than zero");

  return {
    productUnitId: pu ? BigInt(pu.id) : null,
    unitId:
      pu?.unitId ??
      (unitType === "sub" ? (subUnitId ?? baseUnitId) : baseUnitId),
    unitType,
    conversionRate: cr,
    factor,
    baseQuantity: round4(qty * factor),
  };
}

/** Stock quantity a stored line moved. New rows store it; legacy rows used the ProductUnit factor. */
export function lineBaseQuantity(item: any): number {
  if (item?.baseQuantity !== undefined && item?.baseQuantity !== null)
    return Number(item.baseQuantity);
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
  const def = await tx.warehouse.findFirst({ where: { deletedAt: null } });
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
    select: { averageCost: true },
  });
  const balances = tx.stockBalance?.findMany
    ? await tx.stockBalance.findMany({ where: { productId } })
    : [];
  const onHand = Math.max(
    0,
    (balances || []).reduce(
      (s: number, b: any) => s + Number(b.quantity || 0),
      0,
    ),
  );
  const unitCost = lineNetCost / baseQty;
  const oldAvg =
    product?.averageCost !== null && product?.averageCost !== undefined
      ? Number(product.averageCost)
      : null;
  const newAvg =
    oldAvg === null || onHand === 0
      ? unitCost
      : (onHand * oldAvg + baseQty * unitCost) / (onHand + baseQty);
  await tx.product.update({
    where: { id: productId },
    data: { averageCost: Number(newAvg.toFixed(4)) },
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
  const onHand = Math.max(
    0,
    (balances || []).reduce(
      (s: number, b: any) => s + Number(b.quantity || 0),
      0,
    ),
  );
  const remaining = onHand - baseQty;
  if (!(remaining > 0)) return;
  const newAvg = (onHand * oldAvg - baseQty * unitCost) / remaining;
  if (!Number.isFinite(newAvg) || newAvg < 0) return;
  await tx.product.update({
    where: { id: productId },
    data: { averageCost: Number(newAvg.toFixed(4)) },
  });
}
