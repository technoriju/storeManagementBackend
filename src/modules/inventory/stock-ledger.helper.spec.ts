import { ConflictException } from "@nestjs/common";
import {
  applyStockDelta,
  isStockedStatus,
  isCancelledStatus,
  lineBaseQuantity,
  resolveLineUnit,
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
  describe("units: stock is held in the base unit (Box of 90 Packets)", () => {
    // Real shape of product 78: subUnitId is a SubUnit id that equals the Box Unit id
    const product = {
      id: 78n,
      baseUnitId: 3,
      subUnitId: 3,
      conversionRate: 90,
      productUnits: [
        { id: 78n, unitId: 1, conversionFactor: 0.0111, deletedAt: null },
        { id: 1076n, unitId: 3, conversionFactor: 1, deletedAt: null },
      ],
    };

    it("base-unit line moves quantity x 1", () => {
      const u = resolveLineUnit(product, {
        quantity: 2,
        unitType: "base",
        productUnitId: "1076",
      });
      expect(u).toMatchObject({
        unitType: "base",
        baseQuantity: 2,
        productUnitId: 1076n,
        unitId: 3,
      });
    });

    it("sub-unit line moves quantity / conversionRate and records the sub unit, even when the app sends the Box unit id", () => {
      const u = resolveLineUnit(product, {
        quantity: 6,
        unitType: "sub",
        productUnitId: "1076",
      });
      expect(u).toMatchObject({
        unitType: "sub",
        baseQuantity: 0.0667,
        productUnitId: 78n,
        unitId: 1,
      });
    });

    it("90 packets = 1 box", () => {
      expect(
        resolveLineUnit(product, { quantity: 90, unitType: "sub" })
          .baseQuantity,
      ).toBe(1);
    });

    it("unit type is inferred from the ProductUnit when the app sends none", () => {
      expect(
        resolveLineUnit(product, { quantity: 9, productUnitId: "78" }),
      ).toMatchObject({ unitType: "sub", baseQuantity: 0.1 });
      expect(
        resolveLineUnit(product, { quantity: 9, productUnitId: "1076" }),
      ).toMatchObject({ unitType: "base", baseQuantity: 9 });
    });

    it("legacy sub line pointing at the Box ProductUnit is reversed by its own rate, not as boxes", () => {
      expect(
        lineBaseQuantity({
          quantity: 200,
          unitType: "sub",
          conversionRate: 1000,
          baseQuantity: null,
          productUnit: { conversionFactor: 1 },
        }),
      ).toBe(0.2);
      expect(
        lineBaseQuantity({
          quantity: 3,
          unitType: "base",
          baseQuantity: null,
          productUnit: { conversionFactor: 1 },
        }),
      ).toBe(3);
      expect(
        lineBaseQuantity({
          quantity: 6,
          unitType: "sub",
          conversionRate: 90,
          baseQuantity: 0.0667,
        }),
      ).toBe(0.0667);
    });
  });
});
