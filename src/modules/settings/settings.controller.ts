import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Param,
  Body,
  UseGuards,
  Req,
} from "@nestjs/common";
import { ApiTags, ApiOperation, ApiBearerAuth } from "@nestjs/swagger";
import { SettingsService } from "./settings.service";
import { CreateSettingDto } from "./dto/create-setting.dto";
import { UpdateSettingDto } from "./dto/update-setting.dto";
import { YearLockDto } from "./dto/year-lock.dto";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { PermissionsGuard } from "../auth/guards/permissions.guard";
import { Permissions } from "../auth/decorators/permissions.decorator";

@ApiTags("Settings")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PermissionsGuard)
@Controller("settings")
export class SettingsController {
  constructor(private readonly service: SettingsService) {}

  @ApiOperation({ summary: "Get all settings" })
  @Get()
  findAll() {
    return this.service.findAll();
  }

  @ApiOperation({ summary: "Get a setting by key" })
  @Get(":key")
  findByKey(@Param("key") key: string) {
    return this.service.findByKey(key);
  }

  @ApiOperation({ summary: "Close or open financial years (owner only)" })
  @Permissions("*")
  @Put("year-lock")
  setYearLock(@Body() dto: YearLockDto, @Req() req: any) {
    return this.service.setYearLock(dto, req?.user?.id);
  }

  @ApiOperation({ summary: "Update or create a setting by key" })
  @Permissions("settings:general")
  @Put(":key")
  updateByKey(@Param("key") key: string, @Body() dto: UpdateSettingDto) {
    return this.service.upsert(key, dto.value, dto.deviceId);
  }

  @ApiOperation({ summary: "Create or upsert a setting" })
  @Permissions("settings:general")
  @Post()
  create(@Body() dto: CreateSettingDto) {
    return this.service.upsert(dto.key, dto.value, dto.deviceId);
  }

  @ApiOperation({ summary: "Delete a setting by key" })
  @Permissions("settings:general")
  @Delete(":key")
  remove(@Param("key") key: string) {
    return this.service.remove(key);
  }
}
