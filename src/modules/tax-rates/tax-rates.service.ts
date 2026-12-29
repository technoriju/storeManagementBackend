import {
  ConflictException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { PrismaService } from "../../infrastructure/data-access/prisma/prisma.service";
import { CreateTaxRateDto, UpdateTaxRateDto } from "./dto/tax-rate.dto";

const parts = (rate: number) => {
  const full = Math.round(rate * 100) / 100;
  return { igstRate: full, cgstRate: full / 2, sgstRate: full / 2 };
};

@Injectable()
export class TaxRatesService {
  constructor(private readonly prisma: PrismaService) {}

  private format(row: any) {
    return {
      id: row.id,
      name: row.name,
      rate: Number(row.igstRate),
      status: row.status,
      productCount: row._count?.products ?? 0,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  private readonly withCount = {
    _count: { select: { products: { where: { deletedAt: null } } } },
  };

  async findAll() {
    const rows = await this.prisma.taxRate.findMany({
      where: { deletedAt: null },
      include: this.withCount,
      orderBy: [{ igstRate: "asc" }, { id: "asc" }],
    });
    return rows.map((r) => this.format(r));
  }

  private async findOne(id: number) {
    const row = await this.prisma.taxRate.findFirst({
      where: { id, deletedAt: null },
      include: this.withCount,
    });
    if (!row) throw new NotFoundException(`GST rate ${id} not found`);
    return row;
  }

  private async requireFreeRate(rate: number, id = 0) {
    const same = await this.prisma.taxRate.findFirst({
      where: { igstRate: rate, deletedAt: null, id: { not: id } },
    });
    if (same)
      throw new ConflictException(
        `GST ${rate}% is already there: ${same.name}`,
      );
  }

  async create(dto: CreateTaxRateDto) {
    await this.requireFreeRate(dto.rate);
    return this.format(
      await this.prisma.taxRate.create({
        data: {
          name: dto.name.trim(),
          ...parts(dto.rate),
          status: dto.status || "ACTIVE",
        },
      }),
    );
  }

  async update(id: number, dto: UpdateTaxRateDto) {
    const row = await this.findOne(id);
    if (dto.rate !== undefined && dto.rate !== Number(row.igstRate)) {
      if (row._count.products > 0)
        throw new ConflictException(
          `${row._count.products} product(s) use ${row.name}, so its percent cannot change. Add a new rate and choose it in those products.`,
        );
      await this.requireFreeRate(dto.rate, id);
    }
    return this.format(
      await this.prisma.taxRate.update({
        where: { id },
        data: {
          ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
          ...(dto.rate !== undefined ? parts(dto.rate) : {}),
          ...(dto.status !== undefined ? { status: dto.status } : {}),
          version: { increment: 1 },
        },
        include: this.withCount,
      }),
    );
  }

  async remove(id: number) {
    const row = await this.findOne(id);
    if (row._count.products > 0)
      throw new ConflictException(
        `${row._count.products} product(s) use ${row.name}. Switch it off instead.`,
      );
    await this.prisma.taxRate.update({
      where: { id },
      data: { deletedAt: new Date(), version: { increment: 1 } },
    });
    return { success: true };
  }
}
