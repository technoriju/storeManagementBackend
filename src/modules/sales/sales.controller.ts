import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Put,
  Param,
  Delete,
  Query,
  UseGuards,
  Req,
} from "@nestjs/common";
import { ApiTags, ApiOperation, ApiBearerAuth } from "@nestjs/swagger";
import { SalesService } from "./sales.service";
import { CreateSaleDto } from "./dto/create-sale.dto";
import { UpdateSaleDto } from "./dto/update-sale.dto";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { PermissionsGuard } from "../auth/guards/permissions.guard";
import { Permissions } from "../auth/decorators/permissions.decorator";

@ApiTags("Sales")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PermissionsGuard)
@Controller("sales")
export class SalesController {
  constructor(private readonly salesService: SalesService) {}

  @ApiOperation({ summary: "Create a new sale" })
  @Permissions("pos:create")
  @Post()
  create(@Body() createSaleDto: CreateSaleDto, @Req() req: any) {
    return this.salesService.create(createSaleDto, req?.user);
  }

  @ApiOperation({ summary: "Get all sales" })
  @Get()
  findAll(@Query() query?: any) {
    return this.salesService.findAll(query);
  }

  @ApiOperation({ summary: "Get a sale by id" })
  @Get(":id")
  findOne(@Param("id") id: string) {
    return this.salesService.findOne(id);
  }

  @ApiOperation({ summary: "Update a sale by id" })
  @Permissions("sales:edit")
  @Put(":id")
  @Patch(":id")
  update(
    @Param("id") id: string,
    @Body() updateSaleDto: UpdateSaleDto,
    @Req() req: any,
  ) {
    return this.salesService.update(id, updateSaleDto, req?.user);
  }

  @ApiOperation({ summary: "Delete a sale by id or invoice number" })
  @Permissions("sales:delete")
  @Delete(":id")
  remove(@Param("id") id: string) {
    return this.salesService.remove(id);
  }
}
