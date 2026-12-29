import { reverseAverageCost, updateAverageCost } from "./stock-ledger.helper";

/** In-memory product + stock so receive/reverse can be chained like the real flow. */
function makeTx(
  averageCost: number | null,
  onHand: number,
  purchasePrice: number | null = null,
) {
  const state = { averageCost, onHand };
  const tx = {
    state,
    product: {
      findUnique: jest.fn(async () => ({
        averageCost: state.averageCost,
        purchasePrice,
      })),
      update: jest.fn(async ({ data }: any) => {
        state.averageCost = data.averageCost;
      }),
    },
    stockBalance: {
      findMany: jest.fn(async () => [{ quantity: state.onHand }]),
    },
  };
  return tx;
}

describe("weighted average cost (audit PUR-02)", () => {
  it("delete after receive restores the previous average", async () => {
    // 10 on hand at 100, receive 10 at 120 -> avg 110
    const tx = makeTx(100, 10);
    await updateAverageCost(tx, 1n, 10, 1200);
    tx.state.onHand += 10;
    expect(tx.state.averageCost).toBe(110);

    // delete that purchase: reverse 10 at 120 before the stock-out
    await reverseAverageCost(tx, 1n, 10, 120);
    tx.state.onHand -= 10;
    expect(tx.state.averageCost).toBe(100);
  });

  it("partial reversal (some units already returned) uses only the remaining qty", async () => {
    // 20 on hand, avg 110 (10 @100 + 10 @120); 4 of the @120 units were returned earlier
    // -> 16 on hand; reversing the remaining 6 @120 leaves 10 @ ((16*110 - 6*120)/10)
    const tx = makeTx(110, 16);
    await reverseAverageCost(tx, 1n, 6, 120);
    expect(tx.state.averageCost).toBe(104);
  });

  it("leaves the average unchanged when nothing would remain on hand", async () => {
    const tx = makeTx(120, 10);
    await reverseAverageCost(tx, 1n, 10, 120);
    expect(tx.product.update).not.toHaveBeenCalled();
    expect(tx.state.averageCost).toBe(120);
  });

  it("leaves the average unchanged when the result would be negative", async () => {
    // goods from the expensive line were sold at the old average: 2 left @ avg 50
    const tx = makeTx(50, 12);
    await reverseAverageCost(tx, 1n, 10, 500);
    expect(tx.product.update).not.toHaveBeenCalled();
  });

  it("the first purchase does not replace the cost of the opening stock", async () => {
    // opening stock 90 at the product's price of 5, then 10 bought at 10 -> (450 + 100) / 100
    const tx = makeTx(null, 90, 5);
    await updateAverageCost(tx, 1n, 10, 100);
    expect(tx.state.averageCost).toBe(5.5);
  });

  it("does nothing when the product has no average yet", async () => {
    const tx = makeTx(null, 10);
    await reverseAverageCost(tx, 1n, 5, 10);
    expect(tx.product.update).not.toHaveBeenCalled();
  });

  it("warehouse move (out then back in) keeps the average", async () => {
    const tx = makeTx(110, 20);
    await reverseAverageCost(tx, 1n, 10, 120);
    tx.state.onHand -= 10;
    await updateAverageCost(tx, 1n, 10, 1200);
    tx.state.onHand += 10;
    expect(tx.state.averageCost).toBe(110);
  });
});
