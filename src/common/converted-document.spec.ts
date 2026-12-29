import { linkSourceDocument, unlinkSourceDocument } from "./converted-document";

describe("quotation -> sale, purchase order -> purchase", () => {
  const tx: any = {
    quotation: { findFirst: jest.fn(), updateMany: jest.fn() },
    purchaseOrder: { findFirst: jest.fn(), updateMany: jest.fn() },
  };
  beforeEach(() => jest.clearAllMocks());

  it("marks the quotation with its bill", async () => {
    tx.quotation.findFirst.mockResolvedValue({ quotationNumber: "Q-1" });
    tx.quotation.updateMany.mockResolvedValue({ count: 1 });
    await linkSourceDocument(tx, "quotation", "4", 90n);
    expect(tx.quotation.updateMany.mock.calls[0][0]).toMatchObject({
      where: { id: 4n, saleId: null },
      data: { saleId: 90n, status: "Accepted" },
    });
  });

  it("refuses a second bill from the same order", async () => {
    tx.purchaseOrder.findFirst.mockResolvedValue({ orderNumber: "PO-1" });
    tx.purchaseOrder.updateMany.mockResolvedValue({ count: 0 });
    await expect(
      linkSourceDocument(tx, "purchaseOrder", 4, 90n),
    ).rejects.toThrow("Purchase order PO-1 was already made into a bill");
  });

  it("does nothing for an ordinary bill", async () => {
    await linkSourceDocument(tx, "quotation", undefined, 90n);
    expect(tx.quotation.findFirst).not.toHaveBeenCalled();
  });

  it("opens the quotation again when its bill is deleted", async () => {
    await unlinkSourceDocument(tx, "quotation", 90n);
    expect(tx.quotation.updateMany.mock.calls[0][0]).toMatchObject({
      where: { saleId: 90n },
      data: { saleId: null, status: "Sent" },
    });
  });
});
