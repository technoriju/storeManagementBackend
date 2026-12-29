import { BadRequestException, NotFoundException } from "@nestjs/common";
import {
  lineBaseQuantity,
  resolveLineUnit,
  round4,
} from "./stock-ledger.helper";

const EPS = 0.0001;

/**
 * Resolve and validate the lines of a sale or purchase return (audit RET-01, SAL-04).
 *
 * - Quantity: never more than sold/bought minus already returned (stock units).
 * - Unit: a line returned in the same unit as the original line uses that line's exact factor;
 *   otherwise the base-unit rule (base = x 1, sub = / conversionRate).
 * - Value: a line's total may not exceed the original net value of the same stock quantity,
 *   and the return total may not exceed the sum of its lines.
 * - Bill: all returns together may not exceed the bill total. A discount on the whole bill is not
 *   in its lines, so returning them at line value gave back more than was billed (a false advance).
 */
export async function resolveReturnLines(
  tx: any,
  params: {
    label: string;
    originalLines: any[]; // with productUnit
    previousReturnLines: any[]; // with productUnit attached
    items: any[];
    totalAmount: number;
    /** The bill the goods were on */
    bill?: { grandTotal: any; shipping?: any };
  },
): Promise<any[]> {
  const {
    label,
    originalLines,
    previousReturnLines,
    items,
    totalAmount,
    bill,
  } = params;

  const origBase = new Map<string, number>();
  const origValue = new Map<string, number>();
  for (const l of originalLines) {
    const k = l.productId.toString();
    origBase.set(k, (origBase.get(k) || 0) + lineBaseQuantity(l));
    origValue.set(k, (origValue.get(k) || 0) + Number(l.total || 0));
  }
  // A tax on the whole bill is not in its lines either and comes back with the goods
  const linesValue = [...origValue.values()].reduce((s, v) => s + v, 0);
  const goodsValue =
    Number(bill?.grandTotal || 0) - Number(bill?.shipping || 0);
  const billFactor = linesValue > 0 ? Math.max(1, goodsValue / linesValue) : 1;

  const already = new Map<string, number>();
  for (const r of previousReturnLines) {
    const k = r.productId.toString();
    already.set(k, (already.get(k) || 0) + lineBaseQuantity(r));
  }

  const resolved: any[] = [];
  const requested = new Map<string, number>();
  let linesTotal = 0;

  for (const item of items) {
    const qty = Number(item.quantity);
    if (!(qty > 0))
      throw new BadRequestException(
        "Return quantity must be greater than zero",
      );
    const prodId = BigInt(item.productId);
    const k = prodId.toString();
    const candidates = originalLines.filter(
      (l) => l.productId.toString() === k,
    );
    if (candidates.length === 0) {
      throw new BadRequestException(
        `Product ${item.productId} is not on the original ${label}`,
      );
    }
    const product = await tx.product.findUnique({
      where: { id: prodId },
      include: { productUnits: true },
    });
    if (!product)
      throw new NotFoundException(`Product ${item.productId} not found`);

    const sameUnit =
      candidates.find(
        (l) => !item.unitType || !l.unitType || l.unitType === item.unitType,
      ) || null;
    let factor: number;
    let productUnitId: bigint | null;
    let unitId: number;
    if (sameUnit && Number(sameUnit.quantity) > 0) {
      factor = lineBaseQuantity(sameUnit) / Number(sameUnit.quantity);
      productUnitId = sameUnit.productUnitId ?? null;
      unitId = sameUnit.productUnit?.unitId ?? product.baseUnitId ?? 1;
    } else {
      const u = resolveLineUnit(product, { ...item, productUnitId: undefined });
      factor = u.factor;
      productUnitId = u.productUnitId;
      unitId = u.unitId;
    }
    const baseQuantity = round4(qty * factor);
    requested.set(k, (requested.get(k) || 0) + baseQuantity);

    // Value cap: original net value per stock unit
    const ob = origBase.get(k) || 0;
    const valuePerBase = ob > 0 ? (origValue.get(k) || 0) / ob : 0;
    const maxValue = baseQuantity * valuePerBase * billFactor;
    const lineTotal = Number(item.total || 0);
    if (lineTotal < 0 || Number(item.unitPrice || 0) < 0) {
      throw new BadRequestException(
        `Return line for product ${k}: amounts cannot be negative`,
      );
    }
    if (lineTotal > maxValue + 0.05) {
      throw new BadRequestException(
        `Return line for product ${k}: value ${lineTotal.toFixed(2)} exceeds the original value of that quantity (${maxValue.toFixed(2)})`,
      );
    }
    linesTotal += lineTotal;

    resolved.push({
      ...item,
      productId: prodId,
      productUnitId,
      unitId,
      baseQuantity,
    });
  }

  for (const [k, req] of requested) {
    const available = (origBase.get(k) || 0) - (already.get(k) || 0);
    if (req > available + EPS) {
      throw new BadRequestException(
        `Return quantity for product ${k} exceeds the returnable quantity (${round4(Math.max(0, available))})`,
      );
    }
  }

  if (!(totalAmount >= 0) || totalAmount > linesTotal + 0.05) {
    throw new BadRequestException(
      `Return total ${Number(totalAmount).toFixed(2)} must be between 0 and the sum of its lines (${linesTotal.toFixed(2)})`,
    );
  }
  if (bill) {
    const returnedBefore = previousReturnLines.reduce(
      (s, r) => s + Number(r.total || 0),
      0,
    );
    const left = Math.max(0, Number(bill.grandTotal || 0) - returnedBefore);
    if (totalAmount > left + 0.05) {
      throw new BadRequestException(
        `Return total ${Number(totalAmount).toFixed(2)} is more than what is left of the bill (${left.toFixed(2)})`,
      );
    }
  }
  return resolved;
}

/** Return numbers that cannot collide like the old `SRT-<last 6 digits of ms>` (audit RET-03). */
export function generateReturnNumber(
  prefix: string,
  now: Date = new Date(),
): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${String(now.getFullYear()).slice(-2)}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  let rand = "";
  for (let i = 0; i < 4; i++)
    rand += Math.floor(Math.random() * 36).toString(36);
  return `${prefix}-${stamp}-${rand.toUpperCase()}`;
}
