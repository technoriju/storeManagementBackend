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
import { PurchasesService } from "./purchases.service";
import { CreatePurchaseDto } from "./dto/create-purchase.dto";
import { UpdatePurchaseDto } from "./dto/update-purchase.dto";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { PermissionsGuard } from "../auth/guards/permissions.guard";
import { Permissions } from "../auth/decorators/permissions.decorator";

@ApiTags("Purchases")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PermissionsGuard)
@Controller("purchases")
export class PurchasesController {
  constructor(private readonly purchasesService: PurchasesService) {}

  @ApiOperation({ summary: "Create a new purchase" })
  @Permissions("purchases:create")
  @Post()
  create(@Body() createPurchaseDto: CreatePurchaseDto, @Req() req: any) {
    return this.purchasesService.create(createPurchaseDto, req?.user);
  }

  @ApiOperation({ summary: "Get all purchases" })
  @Get()
  findAll(@Query() query?: any) {
    return this.purchasesService.findAll(query);
  }

  @ApiOperation({ summary: "Get a purchase by id" })
  @Get(":id")
  findOne(@Param("id") id: string) {
    return this.purchasesService.findOne(id);
  }

  @ApiOperation({ summary: "Update a purchase by id" })
  @Permissions("purchases:edit")
  @Put(":id")
  @Patch(":id")
  update(
    @Param("id") id: string,
    @Body() updatePurchaseDto: UpdatePurchaseDto,
    @Req() req: any,
  ) {
    return this.purchasesService.update(id, updatePurchaseDto, req?.user);
  }

  @ApiOperation({ summary: "Delete a purchase by id" })
  @Permissions("purchases:delete")
  @Delete(":id")
  remove(@Param("id") id: string) {
    return this.purchasesService.remove(id);
  }
}
