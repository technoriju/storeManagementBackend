import {
  assertYearOpen,
  financialYearLabel,
  financialYearOf,
  financialYearRange,
} from "./financial-year";

const withLock = (value: string | null) => ({
  setting: { findFirst: async () => (value === null ? null : { value }) },
});

describe("financial year", () => {
  it("runs from 1 April to 31 March", () => {
    expect(financialYearOf(new Date(2027, 2, 31, 23, 59, 59))).toBe(2026);
    expect(financialYearOf(new Date(2027, 3, 1))).toBe(2027);
    expect(financialYearOf(new Date(2027, 0, 1))).toBe(2026);
    const { gte, lte } = financialYearRange(2026);
    expect(gte).toEqual(new Date(2026, 3, 1));
    expect(lte).toEqual(new Date(2027, 2, 31, 23, 59, 59, 999));
    expect(financialYearLabel(2026)).toBe("2026-27");
    expect(financialYearLabel(2099)).toBe("2099-00");
  });

  it("refuses entries of a closed year and of every year before it", async () => {
    const tx = withLock('{"closedYear":2025}');
    await expect(assertYearOpen(tx, new Date(2026, 2, 31))).rejects.toThrow(
      /2025-26 is closed/,
    );
    await expect(assertYearOpen(tx, "2020-06-01")).rejects.toThrow(/2020-21/);
    await expect(
      assertYearOpen(tx, new Date(2026, 3, 1)),
    ).resolves.toBeUndefined();
  });

  it("refuses moving an entry into or out of a closed year", async () => {
    const tx = withLock('{"closedYear":2025}');
    const open = new Date(2026, 5, 1);
    const closed = new Date(2026, 0, 1);
    await expect(assertYearOpen(tx, open, closed)).rejects.toThrow();
    await expect(assertYearOpen(tx, closed, open)).rejects.toThrow();
    await expect(
      assertYearOpen(tx, null, undefined, open),
    ).resolves.toBeUndefined();
  });

  it("nothing is closed without the setting", async () => {
    for (const v of [null, "", "{}", '{"closedYear":null}', "broken"])
      await expect(
        assertYearOpen(withLock(v), new Date(2001, 0, 1)),
      ).resolves.toBeUndefined();
  });
});
