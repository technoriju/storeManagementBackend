import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { PrismaService } from "../../infrastructure/data-access/prisma/prisma.service";
import { findDefaultWarehouse } from "../inventory/stock-ledger.helper";
import { CreateWarehouseDto, UpdateWarehouseDto } from "./dto/warehouse.dto";

const clean = (v?: string | null) => String(v ?? "").trim() || null;

@Injectable()
export class WarehousesService {
  constructor(private readonly prisma: PrismaService) {}

  async findAll() {
    const rows = await this.prisma.warehouse.findMany({
      where: { deletedAt: null },
      include: { branch: { select: { id: true, name: true } } },
      orderBy: { id: "asc" },
    });
    const def = await findDefaultWarehouse(this.prisma);
    return rows.map((w) => ({
      ...w,
      isDefault: w.id === def?.id,
      branchName: w.branch.name,
    }));
  }

  private async findOne(tx: any, id: number) {
    const row = await tx.warehouse.findFirst({
      where: { id, deletedAt: null },
    });
    if (!row) throw new NotFoundException(`Warehouse ${id} not found`);
    return row;
  }

  private async requireFreeName(tx: any, name: string, id = 0) {
    const same = await tx.warehouse.findFirst({
      where: { name, deletedAt: null, id: { not: id } },
    });
    if (same) throw new ConflictException(`Warehouse "${name}" already exists`);
  }

  private async requireBranch(tx: any, id?: number): Promise<number> {
    const branch = await tx.branch.findFirst({
      where: { deletedAt: null, ...(id ? { id } : {}) },
      orderBy: { id: "asc" },
    });
    if (!branch)
      throw new BadRequestException(
        id ? `Branch ${id} not found` : "Add a branch first",
      );
    return branch.id;
  }

  async create(dto: CreateWarehouseDto) {
    const name = dto.name.trim();
    return this.prisma.$transaction(async (tx) => {
      await this.requireFreeName(tx, name);
      const branchId = await this.requireBranch(tx, dto.branchId);
      // Until now the oldest warehouse was used without being marked: keep it, not the new one
      const def = await findDefaultWarehouse(tx);
      const isDefault = !def || Boolean(dto.isDefault);
      if (isDefault)
        await tx.warehouse.updateMany({ data: { isDefault: false } });
      else if (!def.isDefault)
        await tx.warehouse.update({
          where: { id: def.id },
          data: { isDefault: true },
        });
      return tx.warehouse.create({
        data: {
          name,
          code: clean(dto.code),
          address: clean(dto.address),
          branchId,
          isDefault,
          deviceId: dto.deviceId || null,
        },
      });
    });
  }

  async update(id: number, dto: UpdateWarehouseDto) {
    return this.prisma.$transaction(async (tx) => {
      await this.findOne(tx, id);
      if (dto.name !== undefined)
        await this.requireFreeName(tx, dto.name.trim(), id);
      const branchId =
        dto.branchId !== undefined
          ? await this.requireBranch(tx, dto.branchId)
          : undefined;
      // Another one is made the default by marking it; the mark is never just taken away
      if (dto.isDefault)
        await tx.warehouse.updateMany({ data: { isDefault: false } });
      return tx.warehouse.update({
        where: { id },
        data: {
          ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
          ...(dto.code !== undefined ? { code: clean(dto.code) } : {}),
          ...(dto.address !== undefined ? { address: clean(dto.address) } : {}),
          ...(branchId ? { branchId } : {}),
          ...(dto.isDefault ? { isDefault: true } : {}),
          version: { increment: 1 },
        },
      });
    });
  }

  async remove(id: number) {
    return this.prisma.$transaction(async (tx) => {
      const row = await this.findOne(tx, id);
      const def = await findDefaultWarehouse(tx);
      if (def?.id === id)
        throw new ConflictException(
          `${row.name} is the default warehouse. Make another one the default first.`,
        );
      const stocked = await tx.stockBalance.count({
        where: { warehouseId: id, quantity: { not: 0 }, deletedAt: null },
      });
      if (stocked)
        throw new ConflictException(
          `${row.name} still holds stock of ${stocked} product(s). Transfer it first.`,
        );
      const [sales, purchases] = await Promise.all([
        tx.sale.count({ where: { warehouseId: id, deletedAt: null } }),
        tx.purchase.count({ where: { warehouseId: id, deletedAt: null } }),
      ]);
      if (sales || purchases)
        throw new ConflictException(
          `${row.name} is used by ${sales + purchases} bill(s) and cannot be deleted.`,
        );
      return tx.warehouse.update({
        where: { id },
        data: {
          deletedAt: new Date(),
          status: "DELETED",
          version: { increment: 1 },
        },
      });
    });
  }
}
