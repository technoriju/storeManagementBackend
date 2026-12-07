import { ConflictException } from "@nestjs/common";
import {
  applyStockDelta,
  isStockedStatus,
  isCancelledStatus,
} from "./stock-ledger.helper";

describe("stock-ledger.helper", () => {
  const mkTx = () => ({
    stockBalance: { updateMany: jest.fn(), create: jest.fn() },
  });

  it("isStockedStatus: only COMPLETED/RECEIVED (any case) move stock; default is stocked", () => {
    expect(isStockedStatus("Completed")).toBe(true);
    expect(isStockedStatus("received")).toBe(true);
    expect(isStockedStatus(undefined)).toBe(true);
    expect(isStockedStatus("Pending")).toBe(false);
    expect(isStockedStatus("Ordered")).toBe(false);
    expect(isCancelledStatus("Cancelled")).toBe(true);
  });

  it("uses an atomic increment instead of read-modify-write", async () => {
    const tx = mkTx();
    tx.stockBalance.updateMany.mockResolvedValue({ count: 1 });
    await applyStockDelta(tx, { productId: 1n, warehouseId: 2, delta: -3 });
    expect(tx.stockBalance.updateMany).toHaveBeenCalledWith({
      where: { productId: 1n, warehouseId: 2 },
      data: { quantity: { increment: -3 } },
    });
    expect(tx.stockBalance.create).not.toHaveBeenCalled();
  });

  it("creates the balance row when none exists", async () => {
    const tx = mkTx();
    tx.stockBalance.updateMany.mockResolvedValue({ count: 0 });
    await applyStockDelta(tx, { productId: 1n, warehouseId: 2, delta: 5 });
    expect(tx.stockBalance.create).toHaveBeenCalledWith({
      data: { productId: 1n, warehouseId: 2, quantity: 5 },
    });
  });

  it("retries the atomic update if another request created the row first (P2002)", async () => {
    const tx = mkTx();
    tx.stockBalance.updateMany
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 });
    tx.stockBalance.create.mockRejectedValue({ code: "P2002" });
    await applyStockDelta(tx, { productId: 1n, warehouseId: 2, delta: 5 });
    expect(tx.stockBalance.updateMany).toHaveBeenCalledTimes(2);
  });

  it("strict mode: refuses to take stock below zero (409) and never creates a negative row", async () => {
    const tx = mkTx();
    tx.stockBalance.updateMany.mockResolvedValue({ count: 0 });
    await expect(
      applyStockDelta(tx, {
        productId: 1n,
        warehouseId: 2,
        delta: -10,
        strict: true,
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(tx.stockBalance.updateMany).toHaveBeenCalledWith({
      where: { productId: 1n, warehouseId: 2, quantity: { gte: 10 } },
      data: { quantity: { increment: -10 } },
    });
    expect(tx.stockBalance.create).not.toHaveBeenCalled();
  });

  it("strict mode does not restrict stock-in movements", async () => {
    const tx = mkTx();
    tx.stockBalance.updateMany.mockResolvedValue({ count: 1 });
    await applyStockDelta(tx, {
      productId: 1n,
      warehouseId: 2,
      delta: 10,
      strict: true,
    });
    expect(tx.stockBalance.updateMany).toHaveBeenCalledWith({
      where: { productId: 1n, warehouseId: 2 },
      data: { quantity: { increment: 10 } },
    });
  });
});
