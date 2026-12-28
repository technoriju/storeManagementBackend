import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  UseGuards,
  Req,
} from "@nestjs/common";
import { ApiTags, ApiOperation, ApiBearerAuth } from "@nestjs/swagger";
import { CustomersService } from "./customers.service";
import { CreateCustomerDto } from "./dto/create-customer.dto";
import { UpdateCustomerDto } from "./dto/update-customer.dto";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { PermissionsGuard } from "../auth/guards/permissions.guard";
import { Permissions } from "../auth/decorators/permissions.decorator";

@ApiTags("Customers")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PermissionsGuard)
@Controller("customers")
export class CustomersController {
  constructor(private readonly service: CustomersService) {}

  @ApiOperation({ summary: "Sync customers (create/update)" })
  @ApiOperation({
    summary:
      "Recalculate every customer balance from the ledger and list the changes",
  })
  @Post("recalculate-balances")
  @Permissions("customers:manage")
  recalculateBalances() {
    return this.service.recalculateAllBalances();
  }

  @ApiOperation({ summary: "Create a new customer" })
  @Permissions("customers:manage|pos:create")
  @Post()
  create(@Body() createDto: CreateCustomerDto, @Req() req: any) {
    return this.service.create(createDto, req?.user);
  }

  @ApiOperation({ summary: "Get all customers" })
  @Get()
  findAll() {
    return this.service.findAll();
  }

  @ApiOperation({ summary: "Get a customer by id" })
  @Get(":id")
  findOne(@Param("id") id: string) {
    return this.service.findOne(+id);
  }

  @ApiOperation({ summary: "Update a customer by id" })
  @Permissions("customers:manage")
  @Patch(":id")
  update(
    @Param("id") id: string,
    @Body() updateDto: UpdateCustomerDto,
    @Req() req: any,
  ) {
    return this.service.update(+id, updateDto, req?.user);
  }

  @ApiOperation({ summary: "Delete a customer by id" })
  @Permissions("customers:manage")
  @Delete(":id")
  remove(@Param("id") id: string) {
    return this.service.remove(+id);
  }
}
