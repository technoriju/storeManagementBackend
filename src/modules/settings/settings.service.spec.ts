import { SettingsController } from "./settings.controller";
import { SettingsService } from "./settings.service";
import { PERMISSIONS_KEY } from "../auth/decorators/permissions.decorator";

describe("SettingsService year lock", () => {
  let row: any = null;
  const prisma: any = {
    setting: {
      findFirst: async () => row,
      findUnique: async () => row,
      create: async ({ data }: any) => (row = data),
      update: async ({ data }: any) => (row = { ...row, ...data }),
    },
  };
  const service = new SettingsService(prisma);
  const saved = () => JSON.parse(row.value);

  beforeEach(() => {
    row = null;
    jest.useFakeTimers().setSystemTime(new Date(2027, 4, 10));
  });
  afterEach(() => jest.useRealTimers());

  it("closes a year that has ended, not the running one", async () => {
    await service.setYearLock({ closedYear: 2026 }, 7);
    expect(saved()).toMatchObject({ closedYear: 2026, changedBy: 7 });
    await expect(service.setYearLock({ closedYear: 2027 })).rejects.toThrow(
      /2027-28 has not ended/,
    );
    expect(saved().closedYear).toBe(2026);
  });

  it("opens a closed year only with a reason", async () => {
    await service.setYearLock({ closedYear: 2026 });
    for (const reason of [undefined, "  "])
      await expect(
        service.setYearLock({ closedYear: 2025, reason }),
      ).rejects.toThrow(/reason/);
    await service.setYearLock({ closedYear: null, reason: "Missing bill" });
    expect(saved()).toMatchObject({
      closedYear: null,
      reason: "Missing bill",
    });
  });

  it("the ordinary settings routes cannot touch it", async () => {
    await service.setYearLock({ closedYear: 2026 });
    for (const key of ["year_lock", "YEAR_LOCK", " year_lock ", "yéar_lock"]) {
      await expect(service.upsert(key, "{}")).rejects.toThrow(/owner/);
      await expect(service.remove(key)).rejects.toThrow(/owner/);
    }
    expect(saved().closedYear).toBe(2026);
  });

  it("only the owner may call it", () => {
    expect(
      Reflect.getMetadata(
        PERMISSIONS_KEY,
        SettingsController.prototype.setYearLock,
      ),
    ).toEqual(["*"]);
  });
});
