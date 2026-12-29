import { ProductsService } from "./products.service";

/**
 * Re-audit: bulk import must only set opening stock for NEW products.
 * Re-importing an existing SKU used to overwrite StockBalance with the sheet value
 * and log a +openingStock OPENING_STOCK movement on top, so balance and ledger drifted.
 */
describe("ProductsService.bulkImport opening stock", () => {
  // Every model/method is a jest.fn; reads resolve to empty, writes echo an id
  function makePrisma(overrides: Record<string, Record<string, jest.Mock>>) {
    const models: Record<string, any> = {
      $transaction: jest.fn(async (ops: any) =>
        Array.isArray(ops) ? Promise.all(ops) : ops(prisma),
      ),
    };
    const prisma: any = new Proxy(
      {},
      {
        get(_t, model: string) {
          if (!models[model]) {
            models[model] = new Proxy(
              { ...(overrides[model] || {}) },
              {
                get(target: any, method: string) {
                  if (!target[method]) {
                    target[method] = jest.fn(async () => {
                      if (method === "findMany") return [];
                      if (method.startsWith("find")) return null;
                      return { id: 1, name: "x" };
                    });
                  }
                  return target[method];
                },
              },
            );
          }
          return models[model];
        },
      },
    );
    return prisma;
  }

  const row = {
    name: "Soap",
    sku: "SOAP-1",
    productCode: "SOAP-1",
    unitName: "Piece",
    openingStock: 50,
  };

  it("does not touch stock when the product already exists", async () => {
    const prisma = makePrisma({
      warehouse: { findFirst: jest.fn().mockResolvedValue({ id: 1 }) },
      product: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: 7n, name: "Soap", sku: "SOAP-1" }),
        update: jest.fn().mockResolvedValue({
          id: 7n,
          name: "Soap",
          sku: "SOAP-1",
          baseUnitId: null,
        }),
      },
    });
    const service = new ProductsService(prisma);

    await service.bulkImport([row]);

    expect(prisma.stockBalance.upsert).not.toHaveBeenCalled();
    expect(prisma.stockBalance.update).not.toHaveBeenCalled();
    expect(prisma.stockTransaction.create).not.toHaveBeenCalled();
  });

  it("creates balance and OPENING_STOCK movement together for a new product", async () => {
    const prisma = makePrisma({
      warehouse: { findFirst: jest.fn().mockResolvedValue({ id: 1 }) },
      unit: { findFirst: jest.fn().mockResolvedValue({ id: 3 }) },
      product: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({
          id: 8n,
          name: "Soap",
          sku: "SOAP-1",
          baseUnitId: null,
        }),
      },
    });
    const service = new ProductsService(prisma);

    await service.bulkImport([row]);

    expect(prisma.stockBalance.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { productId_warehouseId: { productId: 8n, warehouseId: 1 } },
        create: expect.objectContaining({ quantity: 50 }),
      }),
    );
    expect(prisma.stockTransaction.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        transactionType: "OPENING_STOCK",
        baseQuantity: 50,
      }),
    });
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });
});
