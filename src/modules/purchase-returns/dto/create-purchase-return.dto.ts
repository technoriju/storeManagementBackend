import {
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

export class PurchaseReturnItemDto {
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

  @IsOptional()
  @IsString()
  unit?: string;

  @IsOptional()
  @IsString()
  unitType?: string;

  @IsOptional()
  @IsNumber()
  conversionRate?: number;

  @IsNumber()
  total: number;
}

export class CreatePurchaseReturnDto {
  @IsNumericId()
  purchaseId: string | number;

  @IsOptional()
  @IsString()
  returnNumber?: string;

  /** Idempotency key: a retried request with the same key creates the return only once */
  @IsOptional()
  @IsString()
  clientRequestId?: string;

  /** Cash refunded now (optional); recorded as a payment so the cash book matches */
  @IsOptional()
  @IsNumber()
  refundAmount?: number;

  @IsOptional()
  @IsString()
  refundMethod?: string;

  @IsDateString()
  returnDate: string;

  @IsOptional()
  @IsString()
  reason?: string;

  @IsOptional()
  @IsNumber()
  subTotal?: number;

  @IsOptional()
  @IsNumber()
  taxTotal?: number;

  @IsOptional()
  @IsNumber()
  discountTotal?: number;

  @IsNumber()
  totalAmount: number;

  @IsOptional()
  @IsString()
  status?: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => PurchaseReturnItemDto)
  items: PurchaseReturnItemDto[];
}
