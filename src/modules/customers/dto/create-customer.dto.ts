import {
  IsString,
  IsOptional,
  IsNotEmpty,
  IsNumber,
  Max,
  Min,
} from "class-validator";
import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";

export class CreateCustomerDto {
  @ApiProperty({ description: "Name of the customer" })
  @IsString()
  @IsNotEmpty()
  name: string;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  phone?: string;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  email?: string;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  address?: string;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  gstin?: string;

  @ApiPropertyOptional({ description: "Device ID" })
  @IsString()
  @IsOptional()
  deviceId?: string;

  @ApiPropertyOptional({ description: "Status" })
  @IsString()
  @IsOptional()
  status?: string;

  @ApiPropertyOptional({
    description:
      "Balance before the first entry: plus = the customer owes the shop, minus = advance",
  })
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(-9999999999.99)
  @Max(9999999999.99)
  @IsOptional()
  openingBalance?: number;
}
