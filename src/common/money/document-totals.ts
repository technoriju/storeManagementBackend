import { BadRequestException } from "@nestjs/common";

/**
 * Server-side check of the money figures a client sends for a sale or purchase (audit SAL-01).
 *
 * Mirrors the app's formulas:
 *   line total  = max(0, qty x unitPrice - discount) + taxAmount
 *   subTotal    = sum(qty x unitPrice)
 *   grandTotal  = max(0, subTotal - discountTotal + taxTotal + shipping)
 * discountTotal / taxTotal may exceed the line sums (order-level discount / tax).
 *
 * Returns the shipping amount to store. When an older client does not send `shipping`, the
 * non-negative gap between grandTotal and the computed total is taken as shipping.
 */
export interface TotalsInput {
  items: Array<{
    quantity: any;
    unitPrice: any;
    discount?: any;
    taxAmount?: any;
    total: any;
  }>;
  subTotal?: any;
  taxTotal?: any;
  discountTotal?: any;
  grandTotal?: any;
  shipping?: any;
}

const num = (v: any) =>
  v === undefined || v === null || v === "" ? 0 : Number(v);
const close = (a: number, b: number, tol: number) => Math.abs(a - b) <= tol;

export function validateDocumentTotals(
  dto: TotalsInput,
  label = "Document",
): number {
  const items = dto.items || [];
  let gross = 0;
  let lineDiscounts = 0;
  let lineTax = 0;

  items.forEach((it, i) => {
    const q = num(it.quantity);
    const p = num(it.unitPrice);
    const d = num(it.discount);
    const t = num(it.taxAmount);
    if (
      !Number.isFinite(q) ||
      !Number.isFinite(p) ||
      !Number.isFinite(d) ||
      !Number.isFinite(t)
    ) {
      throw new BadRequestException(
        `${label} line ${i + 1}: amounts must be numbers`,
      );
    }
    if (p < 0 || d < 0 || t < 0) {
      throw new BadRequestException(
        `${label} line ${i + 1}: price, discount and tax cannot be negative`,
      );
    }
    if (d > q * p + 0.01) {
      throw new BadRequestException(
        `${label} line ${i + 1}: the discount ${d.toFixed(2)} is more than the price ${(q * p).toFixed(2)}`,
      );
    }
    const expected = Math.max(0, q * p - d) + t;
    if (!close(num(it.total), expected, 0.05 + expected * 0.0005)) {
      throw new BadRequestException(
        `${label} line ${i + 1}: total ${num(it.total).toFixed(2)} does not match quantity x price - discount + tax (${expected.toFixed(2)})`,
      );
    }
    gross += q * p;
    lineDiscounts += d;
    lineTax += t;
  });

  const tolDoc = 0.05 + items.length * 0.01;
  const subTotal = num(dto.subTotal);
  const discountTotal = num(dto.discountTotal);
  const taxTotal = num(dto.taxTotal);
  const grandTotal = num(dto.grandTotal);

  if (!close(subTotal, gross, tolDoc + gross * 0.0005)) {
    throw new BadRequestException(
      `${label}: subTotal ${subTotal.toFixed(2)} does not match the sum of quantity x price (${gross.toFixed(2)})`,
    );
  }
  if (discountTotal < 0 || taxTotal < 0) {
    throw new BadRequestException(
      `${label}: discountTotal and taxTotal cannot be negative`,
    );
  }
  if (discountTotal + tolDoc < lineDiscounts) {
    throw new BadRequestException(
      `${label}: discountTotal is less than the sum of line discounts`,
    );
  }
  if (taxTotal + tolDoc < lineTax) {
    throw new BadRequestException(
      `${label}: taxTotal is less than the sum of line taxes`,
    );
  }

  const beforeShipping = subTotal - discountTotal + taxTotal;
  let shipping: number;
  if (
    dto.shipping === undefined ||
    dto.shipping === null ||
    dto.shipping === ""
  ) {
    shipping = Math.max(
      0,
      Number((grandTotal - Math.max(0, beforeShipping)).toFixed(2)),
    );
  } else {
    shipping = num(dto.shipping);
    if (shipping < 0)
      throw new BadRequestException(`${label}: shipping cannot be negative`);
  }
  if (beforeShipping + shipping < -tolDoc) {
    throw new BadRequestException(
      `${label}: the discount ${discountTotal.toFixed(2)} is more than the amount of the bill`,
    );
  }
  const expectedGrand = Math.max(0, beforeShipping + shipping);
  if (!close(grandTotal, expectedGrand, tolDoc + expectedGrand * 0.0005)) {
    throw new BadRequestException(
      `${label}: grandTotal ${grandTotal.toFixed(2)} does not match subTotal - discount + tax + shipping (${expectedGrand.toFixed(2)})`,
    );
  }
  return Number(shipping.toFixed(2));
}

/** Due and payment status are always derived on the server (audit SAL-03). */
export function derivePaymentState(
  grandTotal: number,
  paid: number,
  returned = 0,
) {
  const effective = Math.max(0, Number((grandTotal - returned).toFixed(2)));
  const due = Math.max(0, Number((effective - paid).toFixed(2)));
  const paymentStatus =
    due === 0 && (paid > 0 || effective === 0)
      ? "Paid"
      : paid > 0
        ? "Partial"
        : "Unpaid";
  return { due, paymentStatus };
}
