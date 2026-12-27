import {
  IsBoolean,
  IsString,
  IsInt,
  IsOptional,
  IsDateString,
  IsNumber,
  IsArray,
  ValidateNested,
} from "class-validator";
import { Type } from "class-transformer";
import { IsNumericId } from "../../../common/validators/is-numeric-id.validator";

export class PurchaseItemDto {
  @IsNumericId()
  productId: string | number;

  @IsOptional()
  @IsNumericId()
  productUnitId?: string | number;

  @IsNumber()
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
  @IsNumber()
  conversionRate?: number;

  @IsOptional()
  @IsString()
  unit?: string;

  @IsOptional()
  @IsString()
  unitName?: string;
}

export class CreatePurchaseDto {
  @IsOptional()
  @IsInt()
  branchId?: number;

  @IsOptional()
  @IsInt()
  warehouseId?: number;

  @IsOptional()
  @IsInt()
  supplierId?: number;

  @IsOptional()
  @IsString()
  supplierName?: string;

  @IsString()
  invoiceNumber: string;

  @IsDateString()
  purchaseDate: string;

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
  @ValidateNested({ each: true })
  @Type(() => PurchaseItemDto)
  items: PurchaseItemDto[];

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
  @IsString()
  notes?: string;

  @IsOptional()
  @IsString()
  paymentStatus?: string;

  @IsOptional()
  @IsNumber()
  advancePayment?: number;

  @IsOptional()
  showPreviousBalance?: boolean;

  @IsOptional()
  @IsNumber()
  previousDue?: number;

  @IsOptional()
  @IsNumber()
  balanceAdjustment?: number;

  /** Cash really paid with this bill (advance not included; may also pay older bills). */
  @IsOptional()
  @IsNumber()
  cashReceived?: number;

  @IsOptional()
  @IsString()
  clientRequestId?: string;

  /** GST of this bill is IGST, as printed on it. Missing: decided from both GSTINs. */
  @IsOptional()
  @IsBoolean()
  isInterState?: boolean;

  /** Purchase order this bill was made from */
  @IsOptional()
  @IsNumericId()
  purchaseOrderId?: string | number;
}
