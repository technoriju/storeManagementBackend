import { IsOptional, IsString, IsInt, Min } from "class-validator";
import { Type } from "class-transformer";
import { ApiPropertyOptional } from "@nestjs/swagger";

export class QueryPaymentsDto {
  @ApiPropertyOptional({ description: "Only payments of this customer" })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  customerId?: number;

  @ApiPropertyOptional({ description: "Only payments of this supplier" })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  supplierId?: number;

  @ApiPropertyOptional({
    description: "Payment date from (YYYY-MM-DD, inclusive)",
  })
  @IsOptional()
  @IsString()
  startDate?: string;

  @ApiPropertyOptional({
    description: "Payment date to (YYYY-MM-DD, inclusive)",
  })
  @IsOptional()
  @IsString()
  endDate?: string;
}
