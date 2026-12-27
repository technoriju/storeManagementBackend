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
import { WarehousesService } from "./warehouses.service";
import { CreateWarehouseDto, UpdateWarehouseDto } from "./dto/warehouse.dto";

@ApiTags("Warehouses")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PermissionsGuard)
@Controller("warehouses")
export class WarehousesController {
  constructor(private readonly service: WarehousesService) {}

  @ApiOperation({ summary: "List" })
  @Get()
  findAll() {
    return this.service.findAll();
  }

  @ApiOperation({ summary: "Create" })
  @Permissions("warehouses:manage")
  @Post()
  create(@Body() dto: CreateWarehouseDto) {
    return this.service.create(dto);
  }

  @ApiOperation({ summary: "Update" })
  @Permissions("warehouses:manage")
  @Patch(":id")
  update(@Param("id") id: string, @Body() dto: UpdateWarehouseDto) {
    return this.service.update(+id, dto);
  }

  @ApiOperation({ summary: "Delete" })
  @Permissions("warehouses:manage")
  @Delete(":id")
  remove(@Param("id") id: string) {
    return this.service.remove(+id);
  }
}
