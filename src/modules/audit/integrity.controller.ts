import { Controller, Get, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiTags } from "@nestjs/swagger";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { PermissionsGuard } from "../auth/guards/permissions.guard";
import { Permissions } from "../auth/decorators/permissions.decorator";
import { IntegrityService } from "./integrity.service";

@ApiTags("Audit")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PermissionsGuard)
@Controller("audit")
export class IntegrityController {
  constructor(private readonly integrity: IntegrityService) {}

  @ApiOperation({
    summary:
      "Read-only check: stock balances vs stock transactions, customer balances vs ledger",
  })
  @Permissions("reports:financial")
  @Get("integrity")
  check() {
    return this.integrity.checkDataIntegrity();
  }
}
