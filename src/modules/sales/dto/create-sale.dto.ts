import {
  IsBoolean,
  IsString,
  IsInt,
  IsOptional,
  IsDateString,
  IsNumber,
  IsArray,
  ValidateNested,
  Min,
  ArrayMinSize,
} from "class-validator";
import { Type } from "class-transformer";
import { IsNumericId } from "../../../common/validators/is-numeric-id.validator";

export class SaleItemDto {
  @IsNumericId()
  productId: string | number;

  @IsOptional()
  @IsNumericId()
  productUnitId?: string | number;

  @IsNumber()
  @Min(0.0001)
  quantity: number;

  @IsNumber()
  unitPrice: number;

  @IsOptional()
  @IsNumber()
  discount?: number;

  @IsOptional()
  @IsNumber()
  taxAmount?: number;

  @IsNumber()
  total: number;

  @IsOptional()
  @IsString()
  unitType?: string;

  @IsOptional()
  @IsString()
  unit?: string;

  @IsOptional()
  @IsString()
  unitName?: string;

  @IsOptional()
  @IsNumber()
  conversionRate?: number;
}

export class CreateSaleDto {
  @IsOptional()
  @IsInt()
  branchId?: number;

  @IsOptional()
  @IsInt()
  warehouseId?: number;

  @IsOptional()
  @IsInt()
  customerId?: number;

  @IsString()
  invoiceNumber: string;

  @IsOptional()
  @IsString()
  clientRequestId?: string;

  @IsDateString()
  saleDate: string;

  @IsOptional()
  @IsString()
  status?: string;

  @IsNumber()
  subTotal: number;

  @IsNumber()
  taxTotal: number;

  @IsNumber()
  discountTotal: number;

  @IsNumber()
  grandTotal: number;

  @IsOptional()
  @IsNumber()
  shipping?: number;

  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => SaleItemDto)
  items: SaleItemDto[];

  @IsOptional()
  @IsNumber()
  paymentAmount?: number;

  @IsOptional()
  @IsString()
  paymentMethod?: string;

  @IsOptional()
  @IsNumber()
  paid?: number;

  @IsOptional()
  @IsNumber()
  due?: number;

  @IsOptional()
  @IsNumber()
  previousDue?: number;

  @IsOptional()
  @IsNumber()
  advancePayment?: number;

  @IsOptional()
  showPreviousBalance?: boolean;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsOptional()
  @IsString()
  paymentStatus?: string;

  @IsOptional()
  @IsNumber()
  balanceAdjustment?: number;

  /** Cash really taken with this bill (advance not included; may also pay older bills). */
  @IsOptional()
  @IsNumber()
  cashReceived?: number;

  /** GST of this bill is IGST, as printed on it. Missing: decided from both GSTINs. */
  @IsOptional()
  @IsBoolean()
  isInterState?: boolean;

  /** Quotation this bill was made from */
  @IsOptional()
  @IsNumericId()
  quotationId?: string | number;
}
