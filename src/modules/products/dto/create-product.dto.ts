import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import {
  IsString,
  IsOptional,
  IsBoolean,
  IsNumber,
  IsEnum,
  Min,
} from "class-validator";
import { IsNumericId } from "../../../common/validators/is-numeric-id.validator";

export class CreateProductsDto {
  @ApiPropertyOptional()
  @IsNumber()
  @IsOptional()
  categoryId?: number;

  @ApiPropertyOptional()
  @IsNumber()
  @IsOptional()
  subCategoryId?: number;

  @ApiPropertyOptional()
  @IsNumber()
  @IsOptional()
  brandId?: number;

  @ApiPropertyOptional()
  @IsNumber()
  @IsOptional()
  taxRateId?: number;

  @ApiPropertyOptional()
  @IsNumber()
  @IsOptional()
  baseUnitId?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumericId()
  defaultPurchaseUnitId?: string | number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumericId()
  defaultSalesUnitId?: string | number;

  @ApiProperty()
  @IsString()
  name: string;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  productCode?: string;

  @ApiProperty()
  @IsString()
  sku: string;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  barcode?: string;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  description?: string;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  hsnCode?: string;

  @ApiPropertyOptional()
  @IsEnum(["GST", "NON_GST"])
  @IsOptional()
  taxType?: "GST" | "NON_GST";

  @ApiPropertyOptional()
  @IsBoolean()
  @IsOptional()
  isPriceInclusive?: boolean;

  @ApiPropertyOptional()
  @IsBoolean()
  @IsOptional()
  isActive?: boolean;

  @ApiPropertyOptional()
  @IsBoolean()
  @IsOptional()
  batchTracking?: boolean;

  @ApiPropertyOptional()
  @IsBoolean()
  @IsOptional()
  expiryTracking?: boolean;

  @ApiPropertyOptional()
  @IsBoolean()
  @IsOptional()
  serialTracking?: boolean;

  @ApiPropertyOptional()
  @IsNumber()
  @IsOptional()
  lowStockLevel?: number;

  @ApiPropertyOptional()
  @IsNumber()
  @IsOptional()
  reorderLevel?: number;

  @ApiPropertyOptional()
  @Min(0, { message: "Prices cannot be negative" })
  @IsNumber()
  @IsOptional()
  purchasePrice?: number;

  @ApiPropertyOptional()
  @Min(0, { message: "Prices cannot be negative" })
  @IsNumber()
  @IsOptional()
  wholesalePrice?: number;

  @ApiPropertyOptional()
  @Min(0, { message: "Prices cannot be negative" })
  @IsNumber()
  @IsOptional()
  retailPrice?: number;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  status?: string;

  // Added for mobile sync compatibility
  @IsOptional()
  id?: any;

  @IsOptional()
  @Min(0, { message: "Prices cannot be negative" })
  @IsNumber()
  price?: number;

  @IsOptional()
  @Min(0, { message: "Prices cannot be negative" })
  @IsNumber()
  cost?: number;

  @IsOptional()
  @IsNumber()
  unitId?: number;

  @IsOptional()
  @IsNumber()
  subUnitId?: number;

  @IsOptional()
  @IsNumber()
  subunitId?: number;

  @IsOptional()
  @IsNumber()
  conversionRate?: number;

  @IsOptional()
  @IsNumber()
  stockQuantity?: number;

  @IsOptional()
  @IsNumber()
  lowStockThreshold?: number;

  @IsOptional()
  createdAt?: any;

  @IsOptional()
  updatedAt?: any;

  @IsOptional()
  @IsString()
  syncStatus?: string;

  @IsOptional()
  mrp?: any;

  @IsOptional()
  @IsString()
  hsn?: string;

  @IsOptional()
  gst?: any;

  @IsOptional()
  openingStock?: any;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  categoryName?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  brandName?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  unit?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  unitName?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  baseUnitName?: string;

  @ApiPropertyOptional()
  @IsOptional()
  subunit?: any;
}
