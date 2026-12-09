/**
 * Soft-delete payments that belong to a document being deleted, and undo their effect on any
 * bank / cash account they moved. Only rows not already deleted are touched, so it is safe to
 * call twice.
 */
export async function voidPayments(tx: any, where: any): Promise<number> {
  if (!tx.payment?.findMany) {
    if (tx.payment?.updateMany)
      await tx.payment.updateMany({
        where: { ...where, deletedAt: null },
        data: { deletedAt: new Date() },
      });
    return 0;
  }
  const rows: any[] = await tx.payment.findMany({
    where: { ...where, deletedAt: null },
  });
  if (rows.length === 0) return 0;
  for (const p of rows) {
    if (p.bankAccountId && tx.bankAccount?.update) {
      const t = String(p.type || "receive").toLowerCase();
      const effect =
        t === "receive" || t === "received"
          ? Number(p.amount)
          : -Number(p.amount);
      await tx.bankAccount.update({
        where: { id: p.bankAccountId },
        data: {
          currentBalance: { increment: -Number(effect.toFixed(2)) },
          version: { increment: 1 },
        },
      });
    }
  }
  await tx.payment.updateMany({
    where: { id: { in: rows.map((p) => p.id) } },
    data: { deletedAt: new Date() },
  });
  return rows.length;
}
