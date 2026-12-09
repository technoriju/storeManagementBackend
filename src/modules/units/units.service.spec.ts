import { ConflictException } from "@nestjs/common";
import { UnitsService } from "./units.service";

describe("UnitsService.remove", () => {
  const make = (inUse: number) => {
    const prisma: any = {
      unit: {
        findFirst: jest.fn().mockResolvedValue({ id: 4, name: "Piece" }),
        update: jest.fn().mockResolvedValue({ id: 4 }),
      },
      product: { count: jest.fn().mockResolvedValue(inUse) },
    };
    return { prisma, service: new UnitsService(prisma) };
  };

  it("refuses to delete a unit that products still use", async () => {
    const { prisma, service } = make(424);
    await expect(service.remove(4)).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.unit.update).not.toHaveBeenCalled();
  });

  it("deletes an unused unit", async () => {
    const { prisma, service } = make(0);
    await service.remove(4);
    expect(prisma.unit.update).toHaveBeenCalled();
  });
});
