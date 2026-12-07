import { BadRequestException } from "@nestjs/common";

/** One vocabulary for payment type and method (audit PAY-08). */

export const RECEIVE_TYPES = ["receive", "received"];
export const PAY_TYPES = ["pay", "paid"];

/** Canonical payment type. Missing -> "receive" (existing default); unknown -> 400. */
export function normalizePaymentType(type?: string | null): "receive" | "pay" {
  if (type === undefined || type === null || String(type).trim() === "")
    return "receive";
  const t = String(type).trim().toLowerCase();
  if (RECEIVE_TYPES.includes(t)) return "receive";
  if (PAY_TYPES.includes(t)) return "pay";
  throw new BadRequestException(
    `Invalid payment type '${type}'. Allowed: receive, pay`,
  );
}

const METHOD_ALIASES: Record<string, string> = {
  cash: "CASH",
  upi: "UPI",
  "upi / qr": "UPI",
  qr: "UPI",
  card: "CARD",
  "credit card": "CARD",
  "debit card": "CARD",
  bank: "BANK",
  "bank transfer": "BANK",
  neft: "BANK",
  rtgs: "BANK",
  imps: "BANK",
  cheque: "CHEQUE",
  check: "CHEQUE",
  online: "ONLINE",
  split: "SPLIT",
  other: "OTHER",
  adjustment: "adjustment", // internal balance-correction rows (matched in lowercase by the ledger)
};

/** Canonical payment method. Missing -> CASH; unknown -> 400. */
export function normalizePaymentMethod(method?: string | null): string {
  if (method === undefined || method === null || String(method).trim() === "")
    return "CASH";
  const m = METHOD_ALIASES[String(method).trim().toLowerCase()];
  if (!m) {
    throw new BadRequestException(
      `Invalid payment method '${method}'. Allowed: ${Object.values(
        METHOD_ALIASES,
      )
        .filter((v, i, a) => a.indexOf(v) === i)
        .join(", ")}`,
    );
  }
  return m;
}
