import { ConflictException } from "@nestjs/common";
import { StockTransfersService } from "./stock-transfers.service";

describe("StockTransfersService", () => {
  let stock: Record<number, number>;
  let tx: any;
  let service: StockTransfersService;
  const dto = (quantity: number, unitType = "base"): any => ({
    fromWarehouseId: 1,
    toWarehouseId: 2,
    items: [{ productId: 7, quantity, unitType }],
  });

  beforeEach(() => {
    stock = { 1: 10, 2: 0 };
    tx = {
      warehouse: {
        findUnique: jest.fn(({ where }: any) =>
          Promise.resolve({ id: where.id }),
        ),
      },
      product: {
        findUnique: jest.fn().mockResolvedValue({
          id: 7n,
          name: "Rice",
          baseUnitId: 1,
          conversionRate: 10,
          productUnits: [],
        }),
        update: jest.fn(),
      },
      stockBalance: {
        updateMany: jest.fn(({ where, data }: any) => {
          const have = stock[where.warehouseId];
          if (where.quantity && have < where.quantity.gte)
            return Promise.resolve({ count: 0 });
          stock[where.warehouseId] = have + data.quantity.increment;
          return Promise.resolve({ count: 1 });
        }),
        findFirst: jest.fn(({ where }: any) =>
          Promise.resolve({ quantity: stock[where.warehouseId] }),
        ),
      },
      stockTransaction: { create: jest.fn() },
      stockTransfer: {
        create: jest.fn().mockResolvedValue({
          id: 1n,
          fromWarehouse: { id: 1, name: "Shop" },
          toWarehouse: { id: 2, name: "Godown" },
        }),
        findFirst: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    tx.$transaction = (cb: any) => cb(tx);
    service = new StockTransfersService(tx);
  });

  it("moves goods and keeps the total", async () => {
    await service.create(dto(4));
    expect(stock).toEqual({ 1: 6, 2: 4 });
    expect(tx.stockTransaction.create).toHaveBeenCalledTimes(2);
  });

  it("counts a small unit as a part of the base unit", async () => {
    await service.create(dto(5, "sub"));
    expect(stock).toEqual({ 1: 9.5, 2: 0.5 });
  });

  it("refuses more than the warehouse holds", async () => {
    await expect(service.create(dto(11))).rejects.toThrow(
      "Rice: only 10 in Shop, 11 needed",
    );
    expect(stock[2]).toBe(0);
  });

  it("refuses one and the same warehouse", async () => {
    await expect(
      service.create({ ...dto(1), toWarehouseId: 1 }),
    ).rejects.toThrow("two different warehouses");
  });

  it("puts the goods back when it is deleted, if they are still there", async () => {
    stock = { 1: 6, 2: 4 };
    tx.stockTransfer.findFirst.mockResolvedValue({
      id: 1n,
      fromWarehouse: { id: 1, name: "Shop" },
      toWarehouse: { id: 2, name: "Godown" },
      items: [
        {
          productId: 7n,
          quantity: 4,
          baseQuantity: 4,
          product: { name: "Rice" },
        },
      ],
    });
    await service.remove(1n);
    expect(stock).toEqual({ 1: 10, 2: 0 });
    await expect(service.remove(1n)).rejects.toThrow(ConflictException);
  });
});
