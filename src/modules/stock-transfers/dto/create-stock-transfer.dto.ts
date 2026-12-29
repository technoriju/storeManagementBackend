import {
  ArrayMinSize,
  IsArray,
  IsDateString,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Min,
  ValidateNested,
} from "class-validator";
import { Type } from "class-transformer";
import { IsNumericId } from "../../../common/validators/is-numeric-id.validator";

export class StockTransferItemDto {
  @IsNumericId()
  productId: string | number;

  @IsNumber()
  @Min(0.0001)
  quantity: number;

  @IsOptional()
  @IsIn(["base", "sub"])
  unitType?: string;
}

export class CreateStockTransferDto {
  @IsInt()
  fromWarehouseId: number;

  @IsInt()
  toWarehouseId: number;

  @IsOptional()
  @IsDateString()
  transferDate?: string;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => StockTransferItemDto)
  items: StockTransferItemDto[];

  @IsOptional()
  @IsString()
  deviceId?: string;

  /** Stable id of this create on the device: a request sent again returns the saved record */
  @IsOptional()
  @IsString()
  clientRequestId?: string;
}
