/** Which GST a bill carries: IGST between two states, CGST + SGST inside one. */

export const BUSINESS_PROFILE_KEY = "business_profile";
export const GST_SETTINGS_KEY = "gst_settings";

/** State code of a GSTIN (its first two digits); null when it is not a GSTIN. */
export function gstStateCode(gstin?: string | null): string | null {
  const g = String(gstin ?? "")
    .trim()
    .toUpperCase();
  return /^\d{2}[A-Z]{5}\d{4}[A-Z][0-9A-Z]{3}$/.test(g) ? g.slice(0, 2) : null;
}

export async function readJsonSetting(tx: any, key: string): Promise<any> {
  const row = await tx.setting?.findFirst?.({
    where: { key, deletedAt: null },
  });
  if (!row?.value) return null;
  try {
    return JSON.parse(row.value);
  } catch (_) {
    return null;
  }
}

/**
 * `sent` is what the app printed on the bill, so it wins. Otherwise both GSTINs decide: a party
 * without a valid GSTIN counts as inside the state.
 */
export async function resolveInterState(
  tx: any,
  sent: unknown,
  partyGstin?: string | null,
): Promise<boolean> {
  if (typeof sent === "boolean") return sent;
  const party = gstStateCode(partyGstin);
  if (!party) return false;
  if ((await readJsonSetting(tx, GST_SETTINGS_KEY))?.igstEnabled === false)
    return false;
  const own = gstStateCode(
    (await readJsonSetting(tx, BUSINESS_PROFILE_KEY))?.gstin,
  );
  return Boolean(own && own !== party);
}

/** Tax of one bill split for display. CGST and SGST are always equal halves. */
export function splitTax(tax: number, isInterState?: boolean | null) {
  const total = Number(Number(tax || 0).toFixed(2));
  if (isInterState) return { cgst: 0, sgst: 0, igst: total };
  const half = Number((Number(tax || 0) / 2).toFixed(2));
  return { cgst: half, sgst: half, igst: 0 };
}
