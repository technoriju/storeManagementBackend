import {
  ConflictException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { PrismaService } from "../../infrastructure/data-access/prisma/prisma.service";
import { CreateBranchDto, UpdateBranchDto } from "./dto/branch.dto";

const clean = (v?: string | null) => String(v ?? "").trim() || null;

/** Places of one business: customers, GSTIN and bill numbers are shared by all of them. */
@Injectable()
export class BranchesService {
  constructor(private readonly prisma: PrismaService) {}

  findAll() {
    return this.prisma.branch.findMany({
      where: { deletedAt: null },
      orderBy: { id: "asc" },
    });
  }

  private async findOne(id: number) {
    const branch = await this.prisma.branch.findFirst({
      where: { id, deletedAt: null },
    });
    if (!branch) throw new NotFoundException(`Branch ${id} not found`);
    return branch;
  }

  private async requireFreeName(name: string, id = 0) {
    const same = await this.prisma.branch.findFirst({
      where: { name, deletedAt: null, id: { not: id } },
    });
    if (same) throw new ConflictException(`Branch "${name}" already exists`);
  }

  async create(dto: CreateBranchDto) {
    const name = dto.name.trim();
    await this.requireFreeName(name);
    const company =
      (await this.prisma.company.findFirst({ where: { deletedAt: null } })) ??
      (await this.prisma.company.create({ data: { name: "Main Company" } }));
    return this.prisma.branch.create({
      data: {
        name,
        code: clean(dto.code),
        address: clean(dto.address),
        phone: clean(dto.phone),
        companyId: company.id,
        deviceId: dto.deviceId || null,
      },
    });
  }

  async update(id: number, dto: UpdateBranchDto) {
    await this.findOne(id);
    if (dto.name !== undefined) await this.requireFreeName(dto.name.trim(), id);
    return this.prisma.branch.update({
      where: { id },
      data: {
        ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
        ...(dto.code !== undefined ? { code: clean(dto.code) } : {}),
        ...(dto.address !== undefined ? { address: clean(dto.address) } : {}),
        ...(dto.phone !== undefined ? { phone: clean(dto.phone) } : {}),
        version: { increment: 1 },
      },
    });
  }

  async remove(id: number) {
    const branch = await this.findOne(id);
    const count = await this.prisma.branch.count({
      where: { deletedAt: null },
    });
    if (count <= 1)
      throw new ConflictException("The last branch cannot be deleted");
    const [warehouses, users] = await Promise.all([
      this.prisma.warehouse.count({ where: { branchId: id, deletedAt: null } }),
      this.prisma.user.count({ where: { branchId: id, deletedAt: null } }),
    ]);
    if (warehouses || users)
      throw new ConflictException(
        `${branch.name} still has ${warehouses} warehouse(s) and ${users} user(s). Move or delete them first.`,
      );
    return this.prisma.branch.update({
      where: { id },
      data: {
        deletedAt: new Date(),
        status: "DELETED",
        version: { increment: 1 },
      },
    });
  }
}
