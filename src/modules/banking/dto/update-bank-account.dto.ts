import { PartialType } from "@nestjs/swagger";
import { IsNumber, IsOptional } from "class-validator";
import { CreateBankAccountDto } from "./create-bank-account.dto";

export class UpdateBankAccountDto extends PartialType(CreateBankAccountDto) {
  /** What is really in the account now. New entries count from here; old reports do not change. */
  @IsOptional()
  @IsNumber()
  realBalance?: number;
}
