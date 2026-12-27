import { ProductsService } from "./products.service";

/** What the database would refuse with a 500, or accept wrongly, is refused with a readable reason. */
describe("ProductsService.create checks", () => {
  const find = (value: any = null) => ({
    findFirst: jest.fn().mockResolvedValue(value),
  });
  const make = (models: any = {}) => {
    const prisma: any = {
      unit: find({ id: 1 }),
      category: find(),
      subCategory: find(),
      brand: find(),
      subUnit: find(),
      ...models,
      product: {
        ...find(),
        create: jest.fn(),
        update: jest.fn(),
        ...models.product,
      },
    };
    return { prisma, service: new ProductsService(prisma) };
  };
  const dto: any = { name: "Rice", sku: "R1", baseUnitId: 1, retailPrice: 10 };

  it("names the category that does not exist", async () => {
    const { service, prisma } = make();
    await expect(service.create({ ...dto, categoryId: 2 })).rejects.toThrow(
      'The category chosen for "Rice" does not exist',
    );
    expect(prisma.product.create).not.toHaveBeenCalled();
  });

  it("names the unit that does not exist", async () => {
    const { service } = make({ unit: find() });
    await expect(service.create(dto)).rejects.toThrow(
      'The unit chosen for "Rice" does not exist',
    );
  });

  it("names the product that already has the SKU", async () => {
    const { service } = make({
      product: find({ id: 5n, name: "Old rice", deletedAt: null }),
    });
    await expect(service.create(dto)).rejects.toThrow(
      'SKU R1 already belongs to "Old rice"',
    );
  });

  it("refuses a negative opening stock", async () => {
    const { service } = make();
    await expect(service.create({ ...dto, openingStock: -5 })).rejects.toThrow(
      "The opening stock cannot be negative",
    );
  });
});
