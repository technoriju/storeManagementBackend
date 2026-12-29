import { readJsonSetting } from "../../common/gst";
import { normalizePaymentMethod } from "./payment-types";

/**
 * Link between payment methods and bank / cash accounts. The owner sets it once in Settings
 * (key `payment_accounts`, e.g. {"CASH":1,"UPI":2}); from then on every new entry moves the account
 * of its method. Entries made before stay without an account, also when they are edited.
 */
export const PAYMENT_ACCOUNTS_KEY = "payment_accounts";

/** Methods without a line of their own in the settings use the account of another one. */
const FALLBACK: Record<string, string> = { ONLINE: "BANK", SPLIT: "OTHER" };

export async function accountForMethod(
  tx: any,
  method?: string | null,
): Promise<number | null> {
  const map = await readJsonSetting(tx, PAYMENT_ACCOUNTS_KEY);
  if (!map) return null;
  const m = normalizePaymentMethod(method);
  if (m === "adjustment") return null; // corrects a balance, no money moved
  const id = Number(map[m] ?? map[FALLBACK[m]]);
  if (!(id > 0)) return null;
  const acc = await tx.bankAccount.findFirst({
    where: { id, deletedAt: null },
    select: { id: true },
  });
  return acc ? acc.id : null;
}

/**
 * Move an account by `delta`. `enteredAt` is when the entry was first saved: an entry older than the
 * balance the owner typed in is already part of that balance, so changing it moves nothing.
 */
export async function moveAccount(
  tx: any,
  accountId: number | null | undefined,
  delta: number,
  enteredAt?: Date | string | null,
): Promise<void> {
  const change = Number(Number(delta).toFixed(2));
  if (!accountId || !change || !tx.bankAccount?.update) return;
  if (enteredAt && tx.bankAccount.findUnique) {
    const acc = await tx.bankAccount.findUnique({
      where: { id: accountId },
      select: { linkStartAt: true },
    });
    if (acc?.linkStartAt && new Date(enteredAt) <= new Date(acc.linkStartAt))
      return;
  }
  await tx.bankAccount.update({
    where: { id: accountId },
    data: {
      currentBalance: { increment: change },
      version: { increment: 1 },
    },
  });
}
