import {
  Injectable,
  NotFoundException,
  ConflictException,
} from "@nestjs/common";
import { PrismaService } from "../../infrastructure/data-access/prisma/prisma.service";
import { CreateSubCategoriesDto } from "./dto/create-subcategory.dto";
import { UpdateSubCategoriesDto } from "./dto/update-subcategory.dto";

@Injectable()
export class SubCategoriesService {
  constructor(private prisma: PrismaService) {}

  async create(createSubCategoriesDto: CreateSubCategoriesDto) {
    const existing = await this.prisma.subCategory.findFirst({
      where: { name: createSubCategoriesDto.name, deletedAt: null },
    });
    if (existing) {
      throw new ConflictException("Subcategory name already exists");
    }

    return this.prisma.subCategory.create({
      data: createSubCategoriesDto,
    });
  }

  async findAll() {
    return this.prisma.subCategory.findMany({
      where: { deletedAt: null },
      orderBy: { id: "desc" },
    });
  }

  async findOne(id: any) {
    const item = await this.prisma.subCategory.findFirst({
      where: { id, deletedAt: null },
    });
    if (!item) {
      throw new NotFoundException("SubCategories not found");
    }
    return item;
  }

  async update(id: any, updateSubCategoriesDto: UpdateSubCategoriesDto) {
    const item = await this.findOne(id);

    if (
      updateSubCategoriesDto.name &&
      updateSubCategoriesDto.name !== item.name
    ) {
      const existing = await this.prisma.subCategory.findFirst({
        where: {
          name: updateSubCategoriesDto.name,
          id: { not: id },
          deletedAt: null,
        },
      });
      if (existing) {
        throw new ConflictException("Subcategory name already exists");
      }
    }

    return this.prisma.subCategory.update({
      where: { id },
      data: updateSubCategoriesDto,
    });
  }

  async remove(id: any) {
    const item = await this.findOne(id);
    // Like a unit: its products would lose their sub category
    const inUse = await this.prisma.product.count({
      where: { subCategoryId: id, deletedAt: null },
    });
    if (inUse > 0) {
      throw new ConflictException(
        `Sub category "${item.name}" is used by ${inUse} product(s). Change their sub category first.`,
      );
    }
    return this.prisma.subCategory.update({
      where: { id },
      data: { deletedAt: new Date() },
    });
  }
}
