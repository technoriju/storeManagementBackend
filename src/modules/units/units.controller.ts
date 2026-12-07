import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  UseGuards,
} from "@nestjs/common";
import { ApiTags, ApiOperation, ApiBearerAuth } from "@nestjs/swagger";
import { UnitsService } from "./units.service";
import { CreateUnitDto } from "./dto/create-unit.dto";
import { UpdateUnitDto } from "./dto/update-unit.dto";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { PermissionsGuard } from "../auth/guards/permissions.guard";
import { Permissions } from "../auth/decorators/permissions.decorator";

@ApiTags("Units")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PermissionsGuard)
@Controller("units")
export class UnitsController {
  constructor(private readonly service: UnitsService) {}

  @ApiOperation({ summary: "Create a new unit" })
  @Permissions("products:create|products:edit")
  @Post()
  create(@Body() createDto: CreateUnitDto) {
    return this.service.create(createDto);
  }

  @ApiOperation({ summary: "Get all units" })
  @Get()
  findAll() {
    return this.service.findAll();
  }

  @ApiOperation({ summary: "Get a unit by id" })
  @Get(":id")
  findOne(@Param("id") id: string) {
    return this.service.findOne(+id);
  }

  @ApiOperation({ summary: "Update a unit by id" })
  @Permissions("products:edit")
  @Patch(":id")
  update(@Param("id") id: string, @Body() updateDto: UpdateUnitDto) {
    return this.service.update(+id, updateDto);
  }

  @ApiOperation({ summary: "Delete a unit by id" })
  @Permissions("products:delete")
  @Delete(":id")
  remove(@Param("id") id: string) {
    return this.service.remove(+id);
  }
}
