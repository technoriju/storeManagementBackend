import { Body, Controller, Post, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiTags } from "@nestjs/swagger";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { DevicesService } from "./devices.service";
import { RegisterDeviceDto } from "./dto/register-device.dto";

@ApiTags("Devices")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller("devices")
export class DevicesController {
  constructor(private readonly service: DevicesService) {}

  @ApiOperation({ summary: "Number of this device for its own bill series" })
  @Post("register")
  register(@Body() dto: RegisterDeviceDto) {
    return this.service.register(dto);
  }
}
