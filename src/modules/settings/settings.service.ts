import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
} from "@nestjs/common";
import {
  closedYear,
  financialYearLabel,
  financialYearRange,
  YEAR_LOCK_KEY,
} from "../../common/financial-year";
import { PrismaService } from "../../infrastructure/data-access/prisma/prisma.service";
import { YearLockDto } from "./dto/year-lock.dto";

/** Only setYearLock may write the year lock. MySQL finds a key in any letter case, so compare like it. */
const assertNotYearLock = (key: string) => {
  if (
    String(key)
      .trim()
      .localeCompare(YEAR_LOCK_KEY, "en", { sensitivity: "base" }) === 0
  )
    throw new ForbiddenException(
      "Only the owner can close or open a financial year",
    );
};

@Injectable()
export class SettingsService {
  private readonly logger = new Logger(SettingsService.name);

  constructor(private readonly prisma: PrismaService) {}

  async findAll() {
    return (this.prisma as any).setting.findMany({
      where: { deletedAt: null },
      orderBy: { key: "asc" },
    });
  }

  async findByKey(key: string) {
    const setting = await (this.prisma as any).setting.findFirst({
      where: { key, deletedAt: null },
    });

    if (!setting) {
      return { key, value: null };
    }

    return setting;
  }

  /** Close every financial year up to `closedYear`, or open years again (null opens all). */
  async setYearLock(dto: YearLockDto, userId?: number) {
    const now = new Date();
    const before = await closedYear(this.prisma);
    const next = dto.closedYear ?? null;
    if (next !== null && financialYearRange(next).lte >= now)
      throw new BadRequestException(
        `The financial year ${financialYearLabel(next)} has not ended yet`,
      );
    const reason = dto.reason?.trim() || null;
    if (before !== null && (next === null || next < before) && !reason)
      throw new BadRequestException(
        "Write the reason for opening a closed year again",
      );
    // The reason also stays in the audit log, which records every write of a setting
    return this.write(YEAR_LOCK_KEY, {
      closedYear: next,
      reason,
      changedBy: userId ?? null,
      changedAt: now.toISOString(),
    });
  }

  async upsert(key: string, value: any, deviceId?: string) {
    assertNotYearLock(key);
    return this.write(key, value, deviceId);
  }

  private async write(key: string, value: any, deviceId?: string) {
    const strVal =
      value !== undefined && value !== null
        ? typeof value === "object"
          ? JSON.stringify(value)
          : String(value)
        : null;

    const existing = await (this.prisma as any).setting.findUnique({
      where: { key },
    });

    if (existing) {
      return (this.prisma as any).setting.update({
        where: { key },
        data: {
          value: strVal,
          deletedAt: null,
          version: (existing.version || 1) + 1,
          ...(deviceId ? { deviceId } : {}),
        },
      });
    }

    return (this.prisma as any).setting.create({
      data: {
        key,
        value: strVal,
        ...(deviceId ? { deviceId } : {}),
      },
    });
  }

  async remove(key: string) {
    assertNotYearLock(key);
    const existing = await (this.prisma as any).setting.findFirst({
      where: { key, deletedAt: null },
    });

    if (!existing) {
      return { success: true };
    }

    return (this.prisma as any).setting.update({
      where: { key },
      data: {
        deletedAt: new Date(),
        version: (existing.version || 1) + 1,
      },
    });
  }
}
