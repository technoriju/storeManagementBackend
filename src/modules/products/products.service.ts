import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../../infrastructure/data-access/prisma/prisma.service";
import { CreateProductsDto } from "./dto/create-product.dto";
import { UpdateProductsDto } from "./dto/update-product.dto";
import { findDefaultWarehouse } from "../inventory/stock-ledger.helper";

@Injectable()
export class ProductsService {
  constructor(private prisma: PrismaService) {}

  private async resolveRelations(dto: any) {
    // 1. Resolve Category
    let categoryId =
      dto.categoryId !== undefined && dto.categoryId !== null
        ? Number(dto.categoryId)
        : null;
    if (categoryId !== null && categoryId <= 0) categoryId = null;

    const catName = String(
      dto.categoryName ||
        dto.category?.name ||
        (typeof dto.category === "string" ? dto.category : "") ||
        "",
    ).trim();
    if (!categoryId && catName) {
      let cat = await this.prisma.category.findFirst({
        where: { name: catName, deletedAt: null },
      });
      if (!cat) {
        cat = await this.prisma.category.create({
          data: { name: catName, status: "ACTIVE" },
        });
      }
      categoryId = cat.id;
    }

    // 2. Resolve Brand
    let brandId =
      dto.brandId !== undefined && dto.brandId !== null
        ? Number(dto.brandId)
        : null;
    if (brandId !== null && brandId <= 0) brandId = null;

    const bName = String(
      dto.brandName ||
        dto.brand?.name ||
        (typeof dto.brand === "string" ? dto.brand : "") ||
        "",
    ).trim();
    if (!brandId && bName) {
      let b = await this.prisma.brand.findFirst({
        where: { name: bName, deletedAt: null },
      });
      if (!b) {
        b = await this.prisma.brand.create({
          data: { name: bName, status: "ACTIVE" },
        });
      }
      brandId = b.id;
    }

    // 3. Resolve Unit
    let baseUnitId = dto.baseUnitId || dto.unitId;
    baseUnitId =
      baseUnitId !== undefined && baseUnitId !== null
        ? Number(baseUnitId)
        : null;
    if (baseUnitId !== null && baseUnitId <= 0) baseUnitId = null;

    const uName = String(
      dto.unit || dto.baseUnitName || dto.unitName || dto.baseUnit?.name || "",
    ).trim();
    if (!baseUnitId && uName) {
      let u = await this.prisma.unit.findFirst({
        where: {
          OR: [{ name: uName }, { shortName: uName }],
          deletedAt: null,
        },
      });
      if (!u) {
        u = await this.prisma.unit.create({
          data: {
            name: uName,
            shortName:
              uName.length <= 10
                ? uName.toLowerCase()
                : uName.substring(0, 10).toLowerCase(),
            status: "ACTIVE",
          },
        });
      }
      baseUnitId = u.id;
    }

    if (!baseUnitId) {
      let defaultUnit = await this.prisma.unit.findFirst({
        where: { deletedAt: null },
      });
      if (!defaultUnit) {
        defaultUnit = await this.prisma.unit.create({
          data: { name: "Piece", shortName: "pcs", status: "ACTIVE" },
        });
      }
      baseUnitId = defaultUnit.id;
    }

    // 4. Resolve Subunit conversion multiplier
    let conversionRate = Number(dto.conversionRate);
    if (!conversionRate || isNaN(conversionRate) || conversionRate <= 0) {
      const rawSub = Number(
        dto.subunit || dto.subUnit || dto.subunitId || dto.subUnitId,
      );
      conversionRate = !isNaN(rawSub) && rawSub > 0 ? rawSub : 1;
    }

    return {
      categoryId,
      brandId,
      baseUnitId,
      conversionRate,
    };
  }

  /** GST % typed on a product -> its tax rate row. undefined = not sent, null = no tax. */
  private async resolveTaxRateId(dto: any): Promise<number | null | undefined> {
    if (dto.taxRateId) return Number(dto.taxRateId);
    if (dto.gst === undefined || dto.gst === null) return undefined;
    const gst = Math.round(Number(dto.gst || 0) * 100) / 100;
    if (!(gst > 0)) return null;
    const existing = await this.prisma.taxRate.findFirst({
      where: { igstRate: gst, deletedAt: null },
    });
    if (existing) return existing.id;
    const created = await this.prisma.taxRate.create({
      data: {
        name: `GST ${gst}%`,
        cgstRate: gst / 2,
        sgstRate: gst / 2,
        igstRate: gst,
      },
    });
    return created.id;
  }

  /**
   * What the database would refuse with an unreadable error: a category, brand or unit that does not
   * exist, and an SKU or barcode of another product. `current` = the stored product of an edit.
   */
  private async checkReferences(data: any, current?: any) {
    const name = data.name ?? current?.name;
    for (const [field, model, label] of [
      ["categoryId", "category", "category"],
      ["subCategoryId", "subCategory", "sub category"],
      ["brandId", "brand", "brand"],
      ["baseUnitId", "unit", "unit"],
    ]) {
      const id = Number(data[field] || 0);
      // A product keeps what it has, also when that was deleted in the meantime
      if (!id || id === Number(current?.[field])) continue;
      const found = await (this.prisma as any)[model].findFirst({
        where: { id, deletedAt: null },
      });
      if (!found)
        throw new BadRequestException(
          `The ${label} chosen for "${name}" does not exist. Open the product and choose another ${label}.`,
        );
    }
    for (const field of ["productCode", "sku", "barcode"]) {
      const code = data[field];
      if (!code || code === current?.[field]) continue;
      const other = await this.prisma.product.findFirst({
        where: {
          [field]: code,
          ...(current ? { id: { not: current.id } } : {}),
        },
      });
      if (!other) continue;
      if (!other.deletedAt)
        throw new ConflictException(
          `${field === "barcode" ? "Barcode" : "SKU"} ${code} already belongs to "${other.name}". Use another one for "${name}".`,
        );
      // A deleted product gives its codes free
      await this.prisma.product.update({
        where: { id: other.id },
        data: {
          [field]: field === "barcode" ? null : `${code}-DELETED-${other.id}`,
        },
      });
    }
  }

  private mapMobileDtoToPrisma(dto: any, isUpdate = false) {
    const data = { ...dto };

    // Map mobile fields to backend fields
    if (data.unitId && !data.baseUnitId) {
      data.baseUnitId = Number(data.unitId);
    }
    if (!data.baseUnitId && !isUpdate) {
      data.baseUnitId = 1; // Fallback
    }
    if (data.baseUnitId) {
      data.baseUnitId = Number(data.baseUnitId);
    }

    const subUnitId = data.subUnitId || data.subunitId;
    if (
      subUnitId !== undefined &&
      subUnitId !== null &&
      subUnitId !== "" &&
      Number(subUnitId) > 0
    ) {
      data.subUnitId = Number(subUnitId);
    } else if (!isUpdate) {
      data.subUnitId = null;
    }

    if (
      data.conversionRate !== undefined &&
      data.conversionRate !== null &&
      data.conversionRate !== ""
    ) {
      data.conversionRate = Number(data.conversionRate) || 1;
    } else if (!isUpdate) {
      data.conversionRate = 1;
    }

    if (!data.productCode && data.sku) {
      data.productCode = String(data.sku).trim();
    }
    if (!data.sku && data.productCode) {
      data.sku = String(data.productCode).trim();
    }
    if (!data.productCode && !isUpdate) {
      const genCode = `PROD-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
      data.productCode = genCode;
      data.sku = genCode;
    }

    if (data.price !== undefined && data.retailPrice === undefined)
      data.retailPrice = data.price;
    if (data.cost !== undefined && data.purchasePrice === undefined)
      data.purchasePrice = data.cost;

    // Numeric defaults: blank -> 0
    data.purchasePrice =
      data.purchasePrice !== undefined &&
      data.purchasePrice !== null &&
      data.purchasePrice !== "" &&
      !isNaN(Number(data.purchasePrice))
        ? Number(data.purchasePrice)
        : 0;
    data.wholesalePrice =
      data.wholesalePrice !== undefined &&
      data.wholesalePrice !== null &&
      data.wholesalePrice !== "" &&
      !isNaN(Number(data.wholesalePrice))
        ? Number(data.wholesalePrice)
        : 0;
    data.retailPrice =
      data.retailPrice !== undefined &&
      data.retailPrice !== null &&
      data.retailPrice !== "" &&
      !isNaN(Number(data.retailPrice))
        ? Number(data.retailPrice)
        : 0;

    if (
      data.lowStockThreshold !== undefined &&
      data.lowStockLevel === undefined
    ) {
      data.lowStockLevel = Number(data.lowStockThreshold) || 0;
    }
    if (data.hsn && !data.hsnCode) data.hsnCode = String(data.hsn).trim();

    if (data.categoryId !== undefined) {
      data.categoryId =
        data.categoryId && Number(data.categoryId) > 0
          ? Number(data.categoryId)
          : null;
    }
    if (data.subCategoryId !== undefined) {
      data.subCategoryId =
        data.subCategoryId && Number(data.subCategoryId) > 0
          ? Number(data.subCategoryId)
          : null;
    }
    if (data.brandId !== undefined) {
      data.brandId =
        data.brandId && Number(data.brandId) > 0 ? Number(data.brandId) : null;
    }

    // String fields: blank -> null
    data.barcode =
      data.barcode && String(data.barcode).trim()
        ? String(data.barcode).trim()
        : null;
    data.hsnCode =
      data.hsnCode && String(data.hsnCode).trim()
        ? String(data.hsnCode).trim()
        : null;
    data.description =
      data.description && String(data.description).trim()
        ? String(data.description).trim()
        : null;

    // Remove offline/unmapped fields so Prisma doesn't crash
    delete data.id;
    delete data.price;
    delete data.cost;
    delete data.unitId;
    delete data.subunitId;
    delete data.subunit;
    delete data.stockQuantity;
    delete data.lowStockThreshold;
    delete data.syncStatus;
    delete data.createdAt;
    delete data.updatedAt;
    delete data.mrp;
    delete data.hsn;
    delete data.gst;
    delete data.openingStock;
    delete data.categoryName;
    delete data.brandName;
    delete data.unit;
    delete data.category;
    delete data.brand;
    delete data.baseUnit;
    delete data.subUnit;

    return data as Prisma.ProductUncheckedCreateInput;
  }

  private async ensureProductUnits(
    productId: bigint,
    baseUnitId: number,
    subUnitId?: number | null,
    conversionRate?: number | null,
  ) {
    try {
      // 1. Ensure base unit ProductUnit exists
      let basePU = await this.prisma.productUnit.findFirst({
        where: { productId, unitId: baseUnitId },
      });
      if (!basePU) {
        basePU = await this.prisma.productUnit.create({
          data: {
            productId,
            unitId: baseUnitId,
            conversionFactor: 1,
          },
        });
      } else if (basePU.deletedAt) {
        basePU = await this.prisma.productUnit.update({
          where: { id: basePU.id },
          data: { deletedAt: null, conversionFactor: 1 },
        });
      }

      let subPU = null;
      if (subUnitId) {
        const subUnit = await this.prisma.subUnit.findFirst({
          where: { id: subUnitId, deletedAt: null },
        });
        if (subUnit) {
          const cFactor = Number(conversionRate || subUnit.multiplier || 1);
          let targetUnit = await this.prisma.unit.findFirst({
            where: {
              OR: [{ name: subUnit.name }, { shortName: subUnit.name }],
            },
          });
          if (!targetUnit) {
            targetUnit = await this.prisma.unit.create({
              data: {
                name: subUnit.name,
                shortName:
                  subUnit.name.length <= 10
                    ? subUnit.name.toLowerCase()
                    : subUnit.name.substring(0, 10).toLowerCase(),
              },
            });
          } else if (targetUnit.deletedAt) {
            targetUnit = await this.prisma.unit.update({
              where: { id: targetUnit.id },
              data: { deletedAt: null },
            });
          }

          if (targetUnit.id !== baseUnitId) {
            subPU = await this.prisma.productUnit.findFirst({
              where: { productId, unitId: targetUnit.id },
            });
            if (!subPU) {
              subPU = await this.prisma.productUnit.create({
                data: {
                  productId,
                  unitId: targetUnit.id,
                  conversionFactor: cFactor > 0 ? 1 / cFactor : 1,
                },
              });
            } else {
              subPU = await this.prisma.productUnit.update({
                where: { id: subPU.id },
                data: {
                  deletedAt: null,
                  conversionFactor: cFactor > 0 ? 1 / cFactor : 1,
                },
              });
            }
          } else {
            subPU = basePU;
          }
        }
      }

      await this.prisma.product.update({
        where: { id: productId },
        data: {
          defaultPurchaseUnitId: basePU.id,
          defaultSalesUnitId: subPU ? subPU.id : basePU.id,
        },
      });
    } catch (e) {
      console.warn("Failed to ensure product units:", e);
    }
  }

  async create(createProductsDto: CreateProductsDto) {
    const relations = await this.resolveRelations(createProductsDto);
    const dtoWithRelations = {
      ...createProductsDto,
      categoryId: relations.categoryId,
      brandId: relations.brandId,
      baseUnitId: relations.baseUnitId,
      conversionRate: relations.conversionRate,
    };
    const rawStock =
      (dtoWithRelations as any).openingStock ??
      (dtoWithRelations as any).stockQuantity ??
      (dtoWithRelations as any).stock;
    const initialQty =
      rawStock !== undefined && rawStock !== null && !isNaN(Number(rawStock))
        ? Number(rawStock)
        : 0;
    if (initialQty < 0)
      throw new BadRequestException("The opening stock cannot be negative");
    const data = this.mapMobileDtoToPrisma(dtoWithRelations, false);
    await this.checkReferences(data);
    data.taxRateId = await this.resolveTaxRateId(createProductsDto);
    if (data.subUnitId) {
      const validSub = await this.prisma.subUnit.findFirst({
        where: { id: Number(data.subUnitId), deletedAt: null },
      });
      if (!validSub) {
        data.subUnitId = null;
      }
    }
    const product = await this.prisma.product
      .create({ data })
      .catch((err: any) => {
        // Saved by someone else in the same moment
        if (err?.code === "P2002")
          throw new ConflictException(
            `The SKU or barcode of "${data.name}" was just used for another product. Use another one.`,
          );
        throw err;
      });
    if (product.baseUnitId) {
      await this.ensureProductUnits(
        product.id,
        product.baseUnitId,
        product.subUnitId,
        Number(product.conversionRate || 1),
      );
    }
    if (initialQty > 0) {
      try {
        let warehouse = await findDefaultWarehouse(this.prisma);
        if (!warehouse) {
          warehouse = await this.prisma.warehouse.findFirst();
        }
        if (!warehouse) {
          const branch =
            (await this.prisma.branch.findFirst({
              where: { deletedAt: null },
            })) || (await this.prisma.branch.findFirst());
          if (branch) {
            warehouse = await this.prisma.warehouse.create({
              data: { name: "Default Warehouse", branchId: branch.id },
            });
          }
        }
        if (warehouse) {
          await this.prisma.stockBalance.create({
            data: {
              productId: product.id,
              warehouseId: warehouse.id,
              quantity: initialQty,
            },
          });
          await this.prisma.stockTransaction.create({
            data: {
              productId: product.id,
              warehouseId: warehouse.id,
              transactionType: "OPENING_STOCK",
              referenceId: `OPENING-${product.id}`,
              unitId: product.baseUnitId || undefined,
              unitQuantity: initialQty,
              baseQuantity: initialQty,
            },
          });
        }
      } catch (err) {
        console.warn("Failed to create opening stock balance:", err);
      }
    }
    return this.findOne(product.id);
  }

  async bulkCreate(items: any[]) {
    return this.bulkImport(items);
  }

  async bulkImport(rawItems: any[]) {
    if (!Array.isArray(rawItems) || rawItems.length === 0) {
      return {
        success: true,
        total: 0,
        createdCount: 0,
        updatedCount: 0,
        failCount: 0,
        errors: [],
        data: [],
      };
    }

    // --- STEP 1: Collect unique Category, Brand, and Unit names ---
    const categoryNameMap = new Map<string, string>(); // lower -> original
    const brandNameMap = new Map<string, string>(); // lower -> original
    const unitNameMap = new Map<string, string>(); // lower -> original

    for (const item of rawItems) {
      if (!item) continue;
      const catName = String(
        item.categoryName ||
          item.category?.name ||
          (typeof item.category === "string" ? item.category : "") ||
          "",
      ).trim();
      if (catName && !item.categoryId) {
        categoryNameMap.set(catName.toLowerCase(), catName);
      }

      const bName = String(
        item.brandName ||
          item.brand?.name ||
          (typeof item.brand === "string" ? item.brand : "") ||
          "",
      ).trim();
      if (bName && !item.brandId) {
        brandNameMap.set(bName.toLowerCase(), bName);
      }

      const uName = String(
        item.unit ||
          item.baseUnitName ||
          item.unitName ||
          item.baseUnit?.name ||
          "",
      ).trim();
      if (uName && !item.baseUnitId && !item.unitId) {
        unitNameMap.set(uName.toLowerCase(), uName);
      }
    }

    // --- STEP 2: Pre-create / Resolve Categories ---
    const categoryIdMap = new Map<string, number>(); // lowerName -> id
    const existingCats = await this.prisma.category.findMany({
      where: { deletedAt: null },
    });
    for (const cat of existingCats) {
      categoryIdMap.set(cat.name.toLowerCase().trim(), cat.id);
    }
    for (const [lowerName, originalName] of categoryNameMap.entries()) {
      if (!categoryIdMap.has(lowerName)) {
        try {
          const createdCat = await this.prisma.category.create({
            data: { name: originalName, status: "ACTIVE" },
          });
          categoryIdMap.set(lowerName, createdCat.id);
        } catch (_) {
          const refetchCat = await this.prisma.category.findFirst({
            where: { name: originalName, deletedAt: null },
          });
          if (refetchCat) categoryIdMap.set(lowerName, refetchCat.id);
        }
      }
    }

    // --- STEP 3: Pre-create / Resolve Brands ---
    const brandIdMap = new Map<string, number>(); // lowerName -> id
    const existingBrands = await this.prisma.brand.findMany({
      where: { deletedAt: null },
    });
    for (const brand of existingBrands) {
      brandIdMap.set(brand.name.toLowerCase().trim(), brand.id);
    }
    for (const [lowerName, originalName] of brandNameMap.entries()) {
      if (!brandIdMap.has(lowerName)) {
        try {
          const createdBrand = await this.prisma.brand.create({
            data: { name: originalName, status: "ACTIVE" },
          });
          brandIdMap.set(lowerName, createdBrand.id);
        } catch (_) {
          const refetchBrand = await this.prisma.brand.findFirst({
            where: { name: originalName, deletedAt: null },
          });
          if (refetchBrand) brandIdMap.set(lowerName, refetchBrand.id);
        }
      }
    }

    // --- STEP 4: Pre-create / Resolve Units ---
    const unitIdMap = new Map<string, number>(); // lowerName -> id
    const existingUnits = await this.prisma.unit.findMany({
      where: { deletedAt: null },
    });
    for (const unit of existingUnits) {
      unitIdMap.set(unit.name.toLowerCase().trim(), unit.id);
      if (unit.shortName) {
        unitIdMap.set(unit.shortName.toLowerCase().trim(), unit.id);
      }
    }
    for (const [lowerName, originalName] of unitNameMap.entries()) {
      if (!unitIdMap.has(lowerName)) {
        try {
          const shortName =
            originalName.length <= 10
              ? originalName.toLowerCase()
              : originalName.substring(0, 10).toLowerCase();
          const createdUnit = await this.prisma.unit.create({
            data: { name: originalName, shortName, status: "ACTIVE" },
          });
          unitIdMap.set(lowerName, createdUnit.id);
          unitIdMap.set(shortName.toLowerCase(), createdUnit.id);
        } catch (_) {
          const refetchUnit = await this.prisma.unit.findFirst({
            where: { name: originalName, deletedAt: null },
          });
          if (refetchUnit) unitIdMap.set(lowerName, refetchUnit.id);
        }
      }
    }

    let defaultUnitId: number;
    if (existingUnits.length > 0) {
      defaultUnitId = existingUnits[0].id;
    } else {
      const defUnit = await this.prisma.unit.create({
        data: { name: "Piece", shortName: "pcs", status: "ACTIVE" },
      });
      defaultUnitId = defUnit.id;
    }

    // Default warehouse for stock balance updates
    let defaultWarehouse = await findDefaultWarehouse(this.prisma);
    if (!defaultWarehouse) {
      let branch =
        (await this.prisma.branch.findFirst({ where: { deletedAt: null } })) ||
        (await this.prisma.branch.findFirst());
      if (!branch) {
        let company = await this.prisma.company.findFirst({
          where: { deletedAt: null },
        });
        if (!company) {
          company = await this.prisma.company.create({
            data: { name: "Main Company", status: "ACTIVE" },
          });
        }
        branch = await this.prisma.branch.create({
          data: {
            name: "Main Branch",
            companyId: company.id,
            status: "ACTIVE",
          },
        });
      }
      defaultWarehouse = await this.prisma.warehouse.create({
        data: {
          name: "Default Warehouse",
          branchId: branch.id,
          status: "ACTIVE",
        },
      });
    }

    // Tax rate cache
    const taxRateCache = new Map<number, number>();
    const existingTaxRates = await this.prisma.taxRate.findMany({
      where: { deletedAt: null },
    });
    for (const tr of existingTaxRates) {
      const full = Number(tr.cgstRate || 0) + Number(tr.sgstRate || 0);
      taxRateCache.set(Math.round(full * 100) / 100, tr.id);
      if (tr.igstRate) {
        taxRateCache.set(Math.round(Number(tr.igstRate) * 100) / 100, tr.id);
      }
    }

    // --- STEP 5: Process each product row ---
    let createdCount = 0;
    let updatedCount = 0;
    let failCount = 0;
    const errors: string[] = [];
    const results: any[] = [];

    const toNum = (val: any, defaultVal = 0): number => {
      if (val === undefined || val === null || val === "") return defaultVal;
      const n = Number(String(val).replace(/[^0-9.-]/g, ""));
      return isNaN(n) ? defaultVal : n;
    };

    const toStrOrNull = (val: any): string | null => {
      if (val === undefined || val === null) return null;
      const s = String(val).trim();
      return s.length > 0 && s.toLowerCase() !== "null" ? s : null;
    };

    for (let i = 0; i < rawItems.length; i++) {
      const item = rawItems[i];
      const rowIdx = i + 1;
      try {
        const name = toStrOrNull(item.name);
        if (!name) {
          failCount++;
          errors.push(`Row ${rowIdx}: Product name is required`);
          continue;
        }

        let sku = toStrOrNull(item.sku);
        let productCode = toStrOrNull(item.productCode || item.code);
        if (!sku && !productCode) {
          const gen = `PRD-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 900)}`;
          sku = gen;
          productCode = gen;
        } else if (!sku) {
          sku = productCode!;
        } else if (!productCode) {
          productCode = sku!;
        }

        // Category resolution
        let categoryId: number | null = null;
        if (item.categoryId && Number(item.categoryId) > 0) {
          categoryId = Number(item.categoryId);
        } else {
          const catName = String(
            item.categoryName ||
              item.category?.name ||
              (typeof item.category === "string" ? item.category : "") ||
              "",
          )
            .trim()
            .toLowerCase();
          if (catName && categoryIdMap.has(catName)) {
            categoryId = categoryIdMap.get(catName)!;
          }
        }

        // Brand resolution
        let brandId: number | null = null;
        if (item.brandId && Number(item.brandId) > 0) {
          brandId = Number(item.brandId);
        } else {
          const bName = String(
            item.brandName ||
              item.brand?.name ||
              (typeof item.brand === "string" ? item.brand : "") ||
              "",
          )
            .trim()
            .toLowerCase();
          if (bName && brandIdMap.has(bName)) {
            brandId = brandIdMap.get(bName)!;
          }
        }

        // Unit resolution
        let baseUnitId: number = defaultUnitId;
        const rawUnitId = item.baseUnitId || item.unitId;
        if (rawUnitId && Number(rawUnitId) > 0) {
          baseUnitId = Number(rawUnitId);
        } else {
          const uName = String(
            item.unit ||
              item.baseUnitName ||
              item.unitName ||
              item.baseUnit?.name ||
              "",
          )
            .trim()
            .toLowerCase();
          if (uName && unitIdMap.has(uName)) {
            baseUnitId = unitIdMap.get(uName)!;
          }
        }

        // Subunit & conversionRate
        let subUnitId: number | null = null;
        const rawSubUnitId = item.subUnitId || item.subunitId;
        if (rawSubUnitId && Number(rawSubUnitId) > 0) {
          subUnitId = Number(rawSubUnitId);
        }
        let conversionRate = toNum(item.conversionRate, 0);
        if (conversionRate <= 0) {
          const rawSub = toNum(item.subunit || item.subUnit, 0);
          conversionRate = rawSub > 0 ? rawSub : 1;
        }

        // Tax Rate resolution
        let taxRateId: number | null = null;
        if (item.taxRateId && Number(item.taxRateId) > 0) {
          taxRateId = Number(item.taxRateId);
        } else {
          const gstVal = toNum(item.gst || item.taxRate, 0);
          if (gstVal > 0) {
            const rounded = Math.round(gstVal * 100) / 100;
            if (taxRateCache.has(rounded)) {
              taxRateId = taxRateCache.get(rounded)!;
            } else {
              const half = rounded / 2;
              try {
                const newTaxRate = await this.prisma.taxRate.create({
                  data: {
                    name: `GST ${rounded}%`,
                    cgstRate: half,
                    sgstRate: half,
                    igstRate: rounded,
                    status: "ACTIVE",
                  },
                });
                taxRateCache.set(rounded, newTaxRate.id);
                taxRateId = newTaxRate.id;
              } catch (taxErr) {
                console.warn(`Could not create tax rate ${rounded}%:`, taxErr);
              }
            }
          }
        }

        // Numbers default to 0
        const purchasePrice = toNum(item.purchasePrice ?? item.cost, 0);
        const wholesalePrice = toNum(item.wholesalePrice, 0);
        const retailPrice = toNum(item.retailPrice ?? item.price, 0);
        const openingStock = toNum(
          item.openingStock ?? item.stockQuantity ?? item.stock,
          0,
        );
        if (
          purchasePrice < 0 ||
          wholesalePrice < 0 ||
          retailPrice < 0 ||
          openingStock < 0
        )
          throw new Error("prices and opening stock cannot be negative");
        const lowStockLevel = toNum(
          item.lowStockLevel ?? item.lowStockThreshold,
          0,
        );
        const reorderLevel = toNum(item.reorderLevel, 0);

        // Strings: blank -> null
        const barcode = toStrOrNull(item.barcode);
        const hsnCode = toStrOrNull(item.hsnCode ?? item.hsn);
        const description = toStrOrNull(item.description);
        const taxType = item.taxType === "NON_GST" ? "NON_GST" : "GST";
        const isActive = item.isActive !== false;
        const isPriceInclusive = item.isPriceInclusive === true;

        // Check if product exists by SKU or Product Code
        const existing = await this.prisma.product.findFirst({
          where: {
            OR: [{ sku }, { productCode }],
            deletedAt: null,
          },
        });
        await this.checkReferences(
          { name, sku, productCode, barcode, categoryId, brandId, baseUnitId },
          existing || undefined,
        );

        let savedProduct: any;

        if (existing) {
          savedProduct = await this.prisma.product.update({
            where: { id: existing.id },
            data: {
              name,
              sku,
              productCode,
              barcode: barcode || existing.barcode,
              categoryId:
                categoryId !== null ? categoryId : existing.categoryId,
              brandId: brandId !== null ? brandId : existing.brandId,
              baseUnitId,
              subUnitId: subUnitId !== null ? subUnitId : existing.subUnitId,
              conversionRate,
              taxRateId: taxRateId !== null ? taxRateId : existing.taxRateId,
              taxType,
              purchasePrice,
              wholesalePrice,
              retailPrice,
              lowStockLevel,
              reorderLevel,
              hsnCode: hsnCode || existing.hsnCode,
              description: description || existing.description,
              isActive,
              isPriceInclusive,
              updatedAt: new Date(),
            },
          });
          updatedCount++;
        } else {
          savedProduct = await this.prisma.product.create({
            data: {
              name,
              sku,
              productCode,
              barcode,
              categoryId,
              brandId,
              baseUnitId,
              subUnitId,
              conversionRate,
              taxRateId,
              taxType,
              purchasePrice,
              wholesalePrice,
              retailPrice,
              lowStockLevel,
              reorderLevel,
              hsnCode,
              description,
              isActive,
              isPriceInclusive,
              status: "ACTIVE",
            },
          });
          createdCount++;
        }

        // Ensure ProductUnit entries
        if (savedProduct.baseUnitId) {
          await this.ensureProductUnits(
            savedProduct.id,
            savedProduct.baseUnitId,
            savedProduct.subUnitId,
            Number(savedProduct.conversionRate || 1),
          );
        }

        // Opening stock only for newly created products. Re-importing an existing
        // product must not overwrite its balance: stock changes only through
        // documents and adjustments (re-audit; same rule as STK-06).
        if (!existing && openingStock > 0 && defaultWarehouse) {
          try {
            await this.prisma.$transaction([
              this.prisma.stockBalance.upsert({
                where: {
                  productId_warehouseId: {
                    productId: savedProduct.id,
                    warehouseId: defaultWarehouse.id,
                  },
                },
                update: { quantity: { increment: openingStock } },
                create: {
                  productId: savedProduct.id,
                  warehouseId: defaultWarehouse.id,
                  quantity: openingStock,
                },
              }),
              this.prisma.stockTransaction.create({
                data: {
                  productId: savedProduct.id,
                  warehouseId: defaultWarehouse.id,
                  transactionType: "OPENING_STOCK",
                  referenceId: `OPENING-${savedProduct.id}-${Date.now()}`,
                  unitId: savedProduct.baseUnitId || undefined,
                  unitQuantity: openingStock,
                  baseQuantity: openingStock,
                },
              }),
            ]);
          } catch (stkErr) {
            console.warn(`Stock balance warning for row ${rowIdx}:`, stkErr);
          }
        }

        results.push({
          id: savedProduct.id.toString(),
          name: savedProduct.name,
          sku: savedProduct.sku,
          productCode: savedProduct.productCode,
          purchasePrice,
          wholesalePrice,
          retailPrice,
          stockQuantity: openingStock,
          categoryId: savedProduct.categoryId,
          categoryName: item.categoryName || null,
          brandId: savedProduct.brandId,
          brandName: item.brandName || null,
          baseUnitId: savedProduct.baseUnitId,
          unitName: item.unitName || item.unit || "Piece",
          conversionRate,
          barcode,
          hsnCode,
          description,
        });
      } catch (rowErr: any) {
        failCount++;
        errors.push(
          `Row ${rowIdx} (${item?.name || "Unknown"}): ${rowErr.message}`,
        );
      }
    }

    return {
      success: failCount === 0,
      total: rawItems.length,
      createdCount,
      updatedCount,
      failCount,
      errors,
      data: results,
    };
  }

  async findAll(query?: any) {
    const where: Prisma.ProductWhereInput = { deletedAt: null };

    if (query?.categoryId) {
      where.categoryId = Number(query.categoryId);
    }
    if (query?.brandId) {
      where.brandId = Number(query.brandId);
    }
    if (query?.search && String(query.search).trim()) {
      const q = String(query.search).trim();
      where.OR = [
        { name: { contains: q } },
        { sku: { contains: q } },
        { productCode: { contains: q } },
        { barcode: { contains: q } },
        { category: { name: { contains: q } } },
        { brand: { name: { contains: q } } },
      ];
    }

    const hasPagination =
      query?.page !== undefined || query?.limit !== undefined;
    const page = Math.max(1, Number(query?.page || 1));
    const limit = Math.max(1, Number(query?.limit || 10));
    const skip = (page - 1) * limit;

    const [total, products] = await Promise.all([
      hasPagination ? this.prisma.product.count({ where }) : Promise.resolve(0),
      this.prisma.product.findMany({
        where,
        include: {
          baseUnit: true,
          subUnit: true,
          category: true,
          subCategory: true,
          brand: true,
          taxRate: true,
          productUnits: { include: { unit: true } },
          stockBalances: true,
        },
        orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
        ...(hasPagination ? { skip, take: limit } : {}),
      }),
    ]);

    const mapped = products.map((p) => {
      const stockQuantity =
        p.stockBalances?.reduce((sum, b) => sum + Number(b.quantity || 0), 0) ??
        0;
      return {
        ...p,
        purchasePrice:
          p.purchasePrice !== null && p.purchasePrice !== undefined
            ? Number(p.purchasePrice)
            : 0,
        wholesalePrice:
          p.wholesalePrice !== null && p.wholesalePrice !== undefined
            ? Number(p.wholesalePrice)
            : 0,
        retailPrice:
          p.retailPrice !== null && p.retailPrice !== undefined
            ? Number(p.retailPrice)
            : 0,
        stockQuantity,
        gst: Number(p.taxRate?.igstRate || 0),
        unitName: p.baseUnit?.name ?? null,
        baseUnitName: p.baseUnit?.name ?? null,
        brandName: p.brand?.name ?? null,
        subUnitName: p.subUnit?.name ?? null,
        categoryName: p.category?.name ?? null,
      };
    });

    if (hasPagination) {
      return {
        data: mapped,
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      };
    }

    return mapped;
  }

  async findOne(id: any) {
    let bigId: bigint;
    try {
      bigId = BigInt(id);
    } catch {
      throw new NotFoundException("Invalid product id");
    }
    const item = await this.prisma.product.findFirst({
      where: { id: bigId, deletedAt: null },
      include: {
        baseUnit: true,
        subUnit: true,
        category: true,
        subCategory: true,
        brand: true,
        taxRate: true,
        productUnits: { include: { unit: true } },
        stockBalances: true,
      },
    });
    if (!item) {
      throw new NotFoundException("Products not found");
    }
    const stockQuantity =
      item.stockBalances?.reduce(
        (sum, b) => sum + Number(b.quantity || 0),
        0,
      ) ?? 0;
    return {
      ...item,
      purchasePrice:
        item.purchasePrice !== null && item.purchasePrice !== undefined
          ? Number(item.purchasePrice)
          : 0,
      wholesalePrice:
        item.wholesalePrice !== null && item.wholesalePrice !== undefined
          ? Number(item.wholesalePrice)
          : 0,
      retailPrice:
        item.retailPrice !== null && item.retailPrice !== undefined
          ? Number(item.retailPrice)
          : 0,
      stockQuantity,
      gst: Number(item.taxRate?.igstRate || 0),
      unitName: item.baseUnit?.name ?? null,
      baseUnitName: item.baseUnit?.name ?? null,
      brandName: item.brand?.name ?? null,
      subUnitName: item.subUnit?.name ?? null,
      categoryName: item.category?.name ?? null,
    };
  }

  async update(id: any, updateProductsDto: UpdateProductsDto) {
    const current = await this.findOne(id);
    const data = this.mapMobileDtoToPrisma(
      updateProductsDto,
      true,
    ) as Prisma.ProductUncheckedUpdateInput;
    await this.checkReferences(data, current);
    data.taxRateId = await this.resolveTaxRateId(updateProductsDto);
    if (data.subUnitId) {
      const validSub = await this.prisma.subUnit.findFirst({
        where: { id: Number(data.subUnitId), deletedAt: null },
      });
      if (!validSub) {
        data.subUnitId = null;
      }
    }
    const product = await this.prisma.product.update({
      where: { id: BigInt(id) },
      data: {
        ...data,
        updatedAt: new Date(),
      },
    });
    if (product.baseUnitId) {
      await this.ensureProductUnits(
        product.id,
        product.baseUnitId,
        product.subUnitId,
        Number(product.conversionRate || 1),
      );
    }
    // Stock is never written by a product edit: the app sends its local stock figure with every
    // edit, which silently overwrote the real balance with no stock transaction. Stock changes
    // only through purchases, sales, returns and stock adjustments (audit STK-06).
    return this.findOne(product.id);
  }

  async remove(id: any) {
    await this.findOne(id);
    const bigId = BigInt(id);
    return this.prisma.$transaction(async (tx) => {
      await tx.stockBalance.updateMany({
        where: { productId: bigId },
        data: { deletedAt: new Date() },
      });
      await tx.productUnit.updateMany({
        where: { productId: bigId },
        data: { deletedAt: new Date() },
      });
      return tx.product.update({
        where: { id: bigId },
        data: { deletedAt: new Date() },
      });
    });
  }
}
