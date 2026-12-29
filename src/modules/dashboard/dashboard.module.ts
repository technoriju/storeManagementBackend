import { Module } from "@nestjs/common";
import { DashboardController } from "./dashboard.controller";
import { DashboardService } from "./dashboard.service";
import { PrismaModule } from "../../infrastructure/data-access/prisma/prisma.module";
import { ReportsModule } from "../reports/reports.module";

@Module({
  imports: [PrismaModule, ReportsModule],
  controllers: [DashboardController],
  providers: [DashboardService],
  exports: [DashboardService],
})
export class DashboardModule {}
