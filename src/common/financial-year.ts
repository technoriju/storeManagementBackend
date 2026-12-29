import { ConflictException } from "@nestjs/common";
import { readJsonSetting } from "./gst";

/**
 * The financial year in India: 1 April to 31 March. A year is named by the calendar year it starts
 * in, so 2026 is 2026-27. Days are those of the server clock, the same as in the reports.
 */
const APRIL = 3;

export function financialYearOf(date: Date): number {
  return date.getMonth() >= APRIL ? date.getFullYear() : date.getFullYear() - 1;
}

export function financialYearRange(year: number): { gte: Date; lte: Date } {
  return {
    gte: new Date(year, APRIL, 1),
    lte: new Date(year + 1, APRIL, 0, 23, 59, 59, 999),
  };
}

export const financialYearLabel = (year: number): string =>
  `${year}-${String((year + 1) % 100).padStart(2, "0")}`;

/** Setting with the last closed year: {"closedYear": 2026} closes everything up to 31 March 2027. */
export const YEAR_LOCK_KEY = "year_lock";

export async function closedYear(tx: any): Promise<number | null> {
  const year = (await readJsonSetting(tx, YEAR_LOCK_KEY))?.closedYear;
  return Number.isInteger(year) ? year : null;
}

/**
 * Entries of a closed year stay as they are. Pass every date the change touches: the stored date of
 * the entry and the new one.
 */
export async function assertYearOpen(
  tx: any,
  ...dates: Array<Date | string | null | undefined>
): Promise<void> {
  const closed = await closedYear(tx);
  if (closed === null) return;
  const years = dates
    .filter((d) => d !== null && d !== undefined)
    .map((d) => financialYearOf(new Date(d as Date)));
  const hit = years.find((y) => y <= closed);
  if (hit !== undefined)
    throw new ConflictException(
      `The financial year ${financialYearLabel(hit)} is closed. Its entries cannot be added, changed or deleted. The owner can open it again in Settings > Financial Year.`,
    );
}
