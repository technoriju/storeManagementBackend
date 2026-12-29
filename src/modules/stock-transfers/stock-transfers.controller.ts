import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  UseGuards,
} from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiTags } from "@nestjs/swagger";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { PermissionsGuard } from "../auth/guards/permissions.guard";
import { Permissions } from "../auth/decorators/permissions.decorator";
import { StockTransfersService } from "./stock-transfers.service";
import { CreateStockTransferDto } from "./dto/create-stock-transfer.dto";

@ApiTags("Stock Transfers")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PermissionsGuard)
@Controller("stock-transfers")
export class StockTransfersController {
  constructor(private readonly service: StockTransfersService) {}

  @ApiOperation({ summary: "List" })
  @Get()
  findAll() {
    return this.service.findAll();
  }

  @ApiOperation({ summary: "Create" })
  @Permissions("stock:transfer")
  @Post()
  create(@Body() dto: CreateStockTransferDto) {
    return this.service.create(dto);
  }

  @ApiOperation({ summary: "Delete" })
  @Permissions("stock:transfer")
  @Delete(":id")
  remove(@Param("id") id: string) {
    return this.service.remove(BigInt(id));
  }
}
