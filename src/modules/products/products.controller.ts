import {
  Controller,
  Get,
  Post,
  Body,
  Put,
  Patch,
  Param,
  Delete,
  Query,
  UseGuards,
} from "@nestjs/common";
import { ApiTags, ApiOperation, ApiBearerAuth } from "@nestjs/swagger";
import { ProductsService } from "./products.service";
import { CreateProductsDto } from "./dto/create-product.dto";
import { UpdateProductsDto } from "./dto/update-product.dto";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { PermissionsGuard } from "../auth/guards/permissions.guard";
import { Permissions } from "../auth/decorators/permissions.decorator";

@ApiTags("Products")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PermissionsGuard)
@Controller("products")
export class ProductsController {
  constructor(private readonly productsService: ProductsService) {}

  @ApiOperation({ summary: "Create a new product" })
  @Permissions("products:create")
  @Post()
  create(@Body() createProductsDto: CreateProductsDto) {
    return this.productsService.create(createProductsDto);
  }

  @ApiOperation({
    summary:
      "Bulk import products (auto-creates category/brand/unit, handles blanks)",
  })
  @Permissions("products:create")
  @Post("bulk-import")
  bulkImport(@Body() body: any) {
    const items = Array.isArray(body)
      ? body
      : body?.items && Array.isArray(body.items)
        ? body.items
        : body?.products && Array.isArray(body.products)
          ? body.products
          : [body];
    return this.productsService.bulkImport(items);
  }

  @ApiOperation({ summary: "Bulk import products alias" })
  @Permissions("products:create")
  @Post("import")
  importProducts(@Body() body: any) {
    const items = Array.isArray(body)
      ? body
      : body?.items && Array.isArray(body.items)
        ? body.items
        : body?.products && Array.isArray(body.products)
          ? body.products
          : [body];
    return this.productsService.bulkImport(items);
  }

  @ApiOperation({ summary: "Bulk import/create products" })
  @Permissions("products:create")
  @Post("bulk")
  bulkCreate(@Body() body: any) {
    const items = Array.isArray(body)
      ? body
      : body?.items && Array.isArray(body.items)
        ? body.items
        : body?.products && Array.isArray(body.products)
          ? body.products
          : [body];
    return this.productsService.bulkImport(items);
  }

  @ApiOperation({ summary: "Get all products" })
  @Get()
  findAll(@Query() query?: any) {
    return this.productsService.findAll(query);
  }

  @ApiOperation({ summary: "Get a product by id" })
  @Get(":id")
  findOne(@Param("id") id: any) {
    return this.productsService.findOne(id);
  }

  @ApiOperation({ summary: "Update a product by id" })
  @Permissions("products:edit")
  @Put(":id")
  @Patch(":id")
  update(@Param("id") id: any, @Body() updateProductsDto: UpdateProductsDto) {
    return this.productsService.update(id, updateProductsDto);
  }

  @ApiOperation({ summary: "Delete a product by id" })
  @Permissions("products:delete")
  @Delete(":id")
  remove(@Param("id") id: any) {
    return this.productsService.remove(id);
  }
}
