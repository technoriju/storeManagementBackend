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
import { SuppliersService } from "./suppliers.service";
import { CreateSupplierDto } from "./dto/create-supplier.dto";
import { UpdateSupplierDto } from "./dto/update-supplier.dto";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { PermissionsGuard } from "../auth/guards/permissions.guard";
import { Permissions } from "../auth/decorators/permissions.decorator";

@ApiTags("Suppliers")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PermissionsGuard)
@Controller("suppliers")
export class SuppliersController {
  constructor(private readonly service: SuppliersService) {}

  @ApiOperation({ summary: "Sync suppliers (create/update)" })
  @ApiOperation({
    summary:
      "Recalculate every supplier balance from the ledger and list the changes",
  })
  @Post("recalculate-balances")
  @Permissions("suppliers:manage")
  recalculateBalances() {
    return this.service.recalculateAllBalances();
  }

  @Permissions("suppliers:manage|purchases:create")
  @Post("sync")
  sync(@Body() payloads: any[]) {
    return this.service.sync(payloads);
  }

  @ApiOperation({ summary: "Create a new supplier" })
  @Permissions("suppliers:manage|purchases:create")
  @Post()
  create(@Body() createDto: CreateSupplierDto) {
    return this.service.create(createDto);
  }

  @ApiOperation({ summary: "Get all suppliers" })
  @Get()
  findAll() {
    return this.service.findAll();
  }

  @ApiOperation({ summary: "Get a supplier by id" })
  @Get(":id")
  findOne(@Param("id") id: string) {
    return this.service.findOne(+id);
  }

  @ApiOperation({ summary: "Update a supplier by id" })
  @Permissions("suppliers:manage")
  @Patch(":id")
  update(@Param("id") id: string, @Body() updateDto: UpdateSupplierDto) {
    return this.service.update(+id, updateDto);
  }

  @ApiOperation({ summary: "Delete a supplier by id" })
  @Permissions("suppliers:manage")
  @Delete(":id")
  remove(@Param("id") id: string) {
    return this.service.remove(+id);
  }
}
