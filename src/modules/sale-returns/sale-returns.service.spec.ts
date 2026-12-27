import { Test } from "@nestjs/testing";
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from "@nestjs/common";
import { SaleReturnsService } from "./sale-returns.service";
import { PrismaService } from "../../infrastructure/data-access/prisma/prisma.service";

describe("SaleReturnsService - stock integrity", () => {
  let service: SaleReturnsService;

  const mkTx = (): any => ({
    saleItem: { findMany: jest.fn() },
    saleReturnItem: {
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn(),
    },
    saleReturn: {
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findMany: jest.fn().mockResolvedValue([]),
    },
    sale: { findUnique: jest.fn(), update: jest.fn() },
    salePayment: { findMany: jest.fn().mockResolvedValue([]) },
    product: { findUnique: jest.fn(), update: jest.fn() },
    productUnit: {
      findUnique: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
    },
    warehouse: { findFirst: jest.fn().mockResolvedValue({ id: 9 }) },
    stockBalance: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      create: jest.fn(),
    },
    stockTransaction: { create: jest.fn() },
    customer: {
      findUnique: jest.fn().mockResolvedValue(null),
      update: jest.fn(),
    },
  });
  let tx: any;
  let prisma: any;

  beforeEach(async () => {
    tx = mkTx();
    prisma = {
      sale: { findFirst: jest.fn() },
      saleReturn: { findFirst: jest.fn() },
      $transaction: jest.fn((cb: any) => cb(tx)),
    };
    const mod = await Test.createTestingModule({
      providers: [
        SaleReturnsService,
        { provide: PrismaService, useValue: prisma },
      ],
    }).compile();
    service = mod.get(SaleReturnsService);
  });

  const dto = (qty: number, extra: any = {}): any => ({
    saleId: "1",
    returnDate: "2026-12-01",
    totalAmount: 100,
    items: [
      { productId: "10", quantity: qty, unitPrice: 100, total: 100, ...extra },
    ],
  });

  const boxPu = { id: 2n, unitId: 1, conversionFactor: 12 };

  function arrangeSale(extra: any = {}) {
    prisma.sale.findFirst.mockResolvedValue({
      id: 1n,
      warehouseId: 3,
      customerId: null,
      status: "COMPLETED",
      grandTotal: 200,
      ...extra,
    });
    tx.saleItem.findMany.mockResolvedValue([
      {
        productId: 10n,
        quantity: 2,
        unitType: "base",
        total: 200,
        productUnit: boxPu,
      },
    ]);
    tx.product.findUnique.mockResolvedValue({
      id: 10n,
      baseUnitId: 1,
      productUnits: [boxPu],
    });
    tx.saleReturn.create.mockResolvedValue({ id: 77n, items: [], sale: {} });
    tx.sale.findUnique.mockResolvedValue({ id: 1n, paid: 0, grandTotal: 200 });
  }

  it("restocks using the SAME factor as the sale (1 Box = 12 pcs), into the sale's warehouse", async () => {
    arrangeSale();
    await service.create(dto(1, { unitType: "base" }));
    expect(tx.stockBalance.updateMany).toHaveBeenCalledWith({
      where: { productId: 10n, warehouseId: 3 },
      data: { quantity: { increment: 12 } },
    });
  });

  it("rejects returning more than was sold (2 boxes sold, 3 requested)", async () => {
    arrangeSale();
    await expect(
      service.create(dto(3, { unitType: "base" })),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(tx.stockBalance.updateMany).not.toHaveBeenCalled();
  });

  it("rejects over-return when earlier returns already used the quantity", async () => {
    arrangeSale();
    tx.saleReturnItem.findMany.mockResolvedValue([
      { productId: 10n, productUnitId: 2n, quantity: 2 },
    ]);
    tx.productUnit.findMany.mockResolvedValue([boxPu]);
    await expect(
      service.create(dto(1, { unitType: "base" })),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it("rejects returns on a deleted/missing sale and on a cancelled sale", async () => {
    prisma.sale.findFirst.mockResolvedValue(null);
    await expect(service.create(dto(1))).rejects.toBeInstanceOf(
      NotFoundException,
    );
    arrangeSale({ status: "Cancelled" });
    await expect(service.create(dto(1))).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it("refuses a return number that another device already used", async () => {
    arrangeSale();
    prisma.saleReturn.findFirst.mockResolvedValue(null);
    prisma.$transaction.mockRejectedValue(
      Object.assign(new Error("Unique constraint failed"), {
        code: "P2002",
        meta: { target: "SaleReturn_returnNumber_key" },
      }),
    );
    await expect(
      service.create({ ...dto(1), returnNumber: "SR-1", clientRequestId: "b" }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it("a full return of a discounted bill cannot credit more than the bill", async () => {
    // 2 boxes at 100 = 200, bill discount 50: the bill was 150
    arrangeSale({ grandTotal: 150 });
    const full = (total: number) => ({
      ...dto(2, { unitType: "base", total }),
      totalAmount: total,
    });
    await expect(service.create(full(200))).rejects.toThrow(
      /what is left of the bill \(150\.00\)/,
    );
    await expect(service.create(full(150))).resolves.toBeDefined();
  });

  it("counts earlier returns against the bill total", async () => {
    arrangeSale({ grandTotal: 150 });
    tx.saleReturnItem.findMany.mockResolvedValue([
      { productId: 10n, productUnitId: 2n, quantity: 1, total: 75 },
    ]);
    tx.productUnit.findMany.mockResolvedValue([boxPu]);
    await expect(service.create(dto(1, { unitType: "base" }))).rejects.toThrow(
      /what is left of the bill \(75\.00\)/,
    );
  });

  it("rejects a product that was not on the invoice", async () => {
    arrangeSale();
    tx.saleItem.findMany.mockResolvedValue([
      { productId: 99n, quantity: 1, productUnit: null },
    ]);
    await expect(service.create(dto(1))).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it("remove(): takes the restocked quantity back out of stock (BUG-02)", async () => {
    prisma.saleReturn.findFirst.mockResolvedValue({
      id: 77n,
      saleId: 1n,
      sale: { id: 1n, warehouseId: 3, customerId: null },
      items: [
        {
          productId: 10n,
          productUnitId: 2n,
          quantity: 1,
          product: { baseUnitId: 1 },
        },
      ],
    });
    tx.productUnit.findMany.mockResolvedValue([boxPu]);
    tx.sale.findUnique.mockResolvedValue({ id: 1n, paid: 0, grandTotal: 200 });
    tx.saleReturn.update.mockResolvedValue({ id: 77n });

    await service.remove(77n);

    expect(tx.stockBalance.updateMany).toHaveBeenCalledWith({
      where: { productId: 10n, warehouseId: 3 },
      data: { quantity: { increment: -12 } },
    });
    expect(tx.stockTransaction.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        transactionType: "SALE_RETURN_CANCELLED",
        baseQuantity: -12,
      }),
    });
  });
});
