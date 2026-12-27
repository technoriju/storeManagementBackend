import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  UseGuards,
} from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiTags } from "@nestjs/swagger";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { PermissionsGuard } from "../auth/guards/permissions.guard";
import { Permissions } from "../auth/decorators/permissions.decorator";
import { TaxRatesService } from "./tax-rates.service";
import { CreateTaxRateDto, UpdateTaxRateDto } from "./dto/tax-rate.dto";

@ApiTags("GST Rates")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PermissionsGuard)
@Controller("tax-rates")
export class TaxRatesController {
  constructor(private readonly service: TaxRatesService) {}

  @ApiOperation({ summary: "List" })
  @Get()
  findAll() {
    return this.service.findAll();
  }

  @ApiOperation({ summary: "Create" })
  @Permissions("settings:general")
  @Post()
  create(@Body() dto: CreateTaxRateDto) {
    return this.service.create(dto);
  }

  @ApiOperation({ summary: "Update" })
  @Permissions("settings:general")
  @Patch(":id")
  update(@Param("id") id: string, @Body() dto: UpdateTaxRateDto) {
    return this.service.update(+id, dto);
  }

  @ApiOperation({ summary: "Delete" })
  @Permissions("settings:general")
  @Delete(":id")
  remove(@Param("id") id: string) {
    return this.service.remove(+id);
  }
}
