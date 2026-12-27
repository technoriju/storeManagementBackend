import { ConflictException } from "@nestjs/common";

/**
 * A quotation becomes one sale, a purchase order one purchase. Runs in the transaction of the new
 * bill, so of two conversions at the same moment only one is saved.
 */
const SOURCES = {
  quotation: {
    link: "saleId",
    number: "quotationNumber",
    label: "Quotation",
    done: "Accepted",
    open: "Sent",
  },
  purchaseOrder: {
    link: "purchaseId",
    number: "orderNumber",
    label: "Purchase order",
    done: "Received",
    open: "Ordered",
  },
} as const;
type Source = keyof typeof SOURCES;

export async function linkSourceDocument(
  tx: any,
  source: Source,
  sourceId: string | number | null | undefined,
  billId: bigint,
) {
  if (!sourceId) return;
  const s = SOURCES[source];
  const id = BigInt(sourceId);
  const doc = await tx[source].findFirst({ where: { id, deletedAt: null } });
  if (!doc) return; // deleted meanwhile: the bill stands on its own
  const claimed = await tx[source].updateMany({
    where: { id, [s.link]: null },
    data: {
      [s.link]: billId,
      status: s.done,
      version: { increment: 1 },
    },
  });
  if (claimed.count !== 1)
    throw new ConflictException(
      `${s.label} ${doc[s.number]} was already made into a bill`,
    );
}

/** The bill was deleted: its quotation / order is open again. */
export async function unlinkSourceDocument(
  tx: any,
  source: Source,
  billId: bigint,
) {
  const s = SOURCES[source];
  await tx[source]?.updateMany?.({
    where: { [s.link]: billId },
    data: { [s.link]: null, status: s.open, version: { increment: 1 } },
  });
}
