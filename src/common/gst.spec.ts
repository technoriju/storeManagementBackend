import { gstStateCode, resolveInterState, splitTax } from "./gst";

const tx = (profile: any, gst: any = null) => ({
  setting: {
    findFirst: ({ where }: any) => {
      const v = where.key === "business_profile" ? profile : gst;
      return Promise.resolve(v ? { value: JSON.stringify(v) } : null);
    },
  },
});
const WB = "19BOBPP9698M1ZR";
const DELHI = "07AAACB1234C1Z5";

describe("GST of a bill", () => {
  it("reads the state only from a real GSTIN", () => {
    expect(gstStateCode(" 19bobpp9698m1zr ")).toBe("19");
    expect(gstStateCode("Unregistered")).toBeNull();
    expect(gstStateCode(null)).toBeNull();
  });

  it("is IGST only between two states", async () => {
    expect(await resolveInterState(tx({ gstin: WB }), undefined, DELHI)).toBe(
      true,
    );
    expect(await resolveInterState(tx({ gstin: WB }), undefined, WB)).toBe(
      false,
    );
    expect(await resolveInterState(tx({ gstin: WB }), undefined, null)).toBe(
      false,
    );
    expect(await resolveInterState(tx(null), undefined, DELHI)).toBe(false);
  });

  it("follows the switch, but never contradicts a printed bill", async () => {
    const off = tx({ gstin: WB }, { igstEnabled: false });
    expect(await resolveInterState(off, undefined, DELHI)).toBe(false);
    expect(await resolveInterState(off, true, DELHI)).toBe(true);
    expect(await resolveInterState(tx({ gstin: WB }), false, DELHI)).toBe(
      false,
    );
  });

  it("splits the tax", () => {
    expect(splitTax(18, false)).toEqual({ cgst: 9, sgst: 9, igst: 0 });
    expect(splitTax(18, true)).toEqual({ cgst: 0, sgst: 0, igst: 18 });
  });
});
