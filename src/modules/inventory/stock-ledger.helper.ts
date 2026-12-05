import { ConflictException } from "@nestjs/common";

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
  const s = String(status ?? "COMPLETED").trim().toUpperCase();
  return s === "COMPLETED" || s === "RECEIVED";
}

export function isCancelledStatus(status?: string | null): boolean {
  return String(status ?? "").trim().toUpperCase() === "CANCELLED";
}

export function strictStockEnabled(): boolean {
  return String(process.env.STRICT_STOCK ?? "").trim().toLowerCase() === "true";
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

export async function applyStockDelta(tx: any, input: StockDeltaInput): Promise<void> {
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
  if (updated && updated.count > 0) return;

  if (strict) {
    // Either no balance row exists or it holds less than required.
    throw new ConflictException(
      `Insufficient stock for product ${productId.toString()} in warehouse ${warehouseId}`,
    );
  }

  try {
    await tx.stockBalance.create({ data: { productId, warehouseId, quantity: delta } });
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

/** Resolve the warehouse for a document; never silently picks a hard-coded id. */
export async function resolveWarehouseId(tx: any, preferred?: number | null): Promise<number | null> {
  if (preferred) return preferred;
  const wh =
    (await tx.warehouse.findFirst({ where: { deletedAt: null } })) || (await tx.warehouse.findFirst());
  return wh ? wh.id : null;
}
