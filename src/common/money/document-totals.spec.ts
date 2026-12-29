import { validateDocumentTotals } from "./document-totals";

describe("validateDocumentTotals: discounts", () => {
  const line = { quantity: 2, unitPrice: 50, taxAmount: 0 };

  it("accepts a discount up to the price", () => {
    const dto = {
      items: [{ ...line, discount: 100, total: 0 }],
      subTotal: 100,
      discountTotal: 100,
      grandTotal: 0,
    };
    expect(validateDocumentTotals(dto, "Sale")).toBe(0);
  });

  it("refuses a line discount above the price of the line", () => {
    const dto = {
      items: [{ ...line, discount: 150, total: 0 }],
      subTotal: 100,
      discountTotal: 150,
      grandTotal: 0,
    };
    expect(() => validateDocumentTotals(dto, "Sale")).toThrow(
      "Sale line 1: the discount 150.00 is more than the price 100.00",
    );
  });

  it("refuses a bill discount above the amount of the bill", () => {
    const dto = {
      items: [{ ...line, discount: 0, total: 100 }],
      subTotal: 100,
      discountTotal: 500,
      grandTotal: 0,
    };
    expect(() => validateDocumentTotals(dto, "Sale")).toThrow(
      "the discount 500.00 is more than the amount of the bill",
    );
  });
});
