import { Module } from "@nestjs/common";
import { AuditModule } from "../audit/audit.module";
import { ReportsModule } from "../reports/reports.module";
import { SettingsController } from "./settings.controller";
import { SettingsService } from "./settings.service";
import { YearEndService } from "./year-end.service";

@Module({
  imports: [ReportsModule, AuditModule],
  controllers: [SettingsController],
  providers: [SettingsService, YearEndService],
  exports: [SettingsService],
})
export class SettingsModule {}
