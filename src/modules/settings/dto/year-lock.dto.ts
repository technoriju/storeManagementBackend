import { IsInt, IsOptional, IsString, Max, Min } from "class-validator";
import { ApiPropertyOptional } from "@nestjs/swagger";

export class YearLockDto {
  @ApiPropertyOptional({
    description:
      "Last closed financial year by its starting year: 2026 closes everything up to 31 March 2027. Null opens every year.",
  })
  @IsInt()
  @Min(2000)
  @Max(2100)
  @IsOptional()
  closedYear?: number | null;

  @ApiPropertyOptional({
    description: "Why; required when a closed year is opened again",
  })
  @IsString()
  @IsOptional()
  reason?: string;
}
