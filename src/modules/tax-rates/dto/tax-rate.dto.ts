import { PartialType } from "@nestjs/swagger";
import {
  IsIn,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  Min,
} from "class-validator";

export class CreateTaxRateDto {
  @IsString()
  @IsNotEmpty()
  name: string;

  /** Full GST percent; CGST and SGST are half of it each */
  @IsNumber()
  @Min(0)
  @Max(100)
  rate: number;

  @IsOptional()
  @IsIn(["ACTIVE", "INACTIVE"])
  status?: string;
}

export class UpdateTaxRateDto extends PartialType(CreateTaxRateDto) {}
