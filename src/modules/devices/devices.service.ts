import { Injectable } from "@nestjs/common";
import { PrismaService } from "../../infrastructure/data-access/prisma/prisma.service";
import { RegisterDeviceDto } from "./dto/register-device.dto";

@Injectable()
export class DevicesService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * The number of this device in its bill numbers (S3/26-27/00001). The same device always gets the
   * same number back, and two devices never share one, so both can make bills without internet.
   */
  async register(dto: RegisterDeviceDto) {
    const find = () =>
      this.prisma.device.findUnique({
        where: { deviceToken: dto.deviceToken },
        select: { id: true },
      });
    const known = await find();
    if (known) return { number: known.id };
    try {
      const { id } = await this.prisma.device.create({
        data: { deviceToken: dto.deviceToken, name: dto.name },
        select: { id: true },
      });
      return { number: id };
    } catch (err: any) {
      // The same device asked twice at once
      const other = err?.code === "P2002" ? await find() : null;
      if (other) return { number: other.id };
      throw err;
    }
  }
}
