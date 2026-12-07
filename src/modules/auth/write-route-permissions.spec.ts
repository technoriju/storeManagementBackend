import { RequestMethod } from "@nestjs/common";
import { GUARDS_METADATA, METHOD_METADATA } from "@nestjs/common/constants";
import { PERMISSIONS_KEY } from "./decorators/permissions.decorator";
import { PermissionsGuard } from "./guards/permissions.guard";
import { BrandsController } from "../brands/brands.controller";
import { CategoriesController } from "../categories/categories.controller";
import { SubCategoriesController } from "../subcategories/subcategories.controller";
import { UnitsController } from "../units/units.controller";
import { SubUnitsController } from "../subunits/subunits.controller";
import { BarcodeController } from "../barcode/barcode.controller";
import { ReportsController } from "../reports/reports.controller";
import { AttendanceController } from "../hrm/attendance/attendance.controller";
import { DepartmentsController } from "../hrm/departments/departments.controller";
import { DesignationsController } from "../hrm/designations/designations.controller";
import { EmployeesController } from "../hrm/employees/employees.controller";
import { HolidaysController } from "../hrm/holidays/holidays.controller";
import { LeavesController } from "../hrm/leaves/leaves.controller";
import { PayrollController } from "../hrm/payroll/payroll.controller";
import { ShiftsController } from "../hrm/shifts/shifts.controller";

const WRITE_METHODS = [
  RequestMethod.POST,
  RequestMethod.PUT,
  RequestMethod.PATCH,
  RequestMethod.DELETE,
];

// Read-only POST routes (no database write), allowed with login only
const READ_ONLY_POSTS = new Set([
  "BarcodeController.getBarcodePrintPayload",
  "BarcodeController.generateUniqueBarcode",
]);

const controllers: any[] = [
  BrandsController,
  CategoriesController,
  SubCategoriesController,
  UnitsController,
  SubUnitsController,
  BarcodeController,
  ReportsController,
  AttendanceController,
  DepartmentsController,
  DesignationsController,
  EmployeesController,
  HolidaysController,
  LeavesController,
  PayrollController,
  ShiftsController,
];

describe("Write routes require a permission (re-audit RA-01)", () => {
  for (const ctrl of controllers) {
    const proto = ctrl.prototype;
    const handlers = Object.getOwnPropertyNames(proto).filter((name) => {
      if (name === "constructor") return false;
      const method = Reflect.getMetadata(METHOD_METADATA, proto[name]);
      return WRITE_METHODS.includes(method);
    });

    it(`${ctrl.name} write routes have @Permissions and PermissionsGuard`, () => {
      expect(handlers.length).toBeGreaterThan(0);
      for (const name of handlers) {
        if (READ_ONLY_POSTS.has(`${ctrl.name}.${name}`)) continue;
        const handler = proto[name];
        const perms = Reflect.getMetadata(PERMISSIONS_KEY, handler);
        expect({ route: `${ctrl.name}.${name}`, perms }).toEqual({
          route: `${ctrl.name}.${name}`,
          perms: expect.arrayContaining([expect.any(String)]),
        });
        const guards = [
          ...(Reflect.getMetadata(GUARDS_METADATA, ctrl) || []),
          ...(Reflect.getMetadata(GUARDS_METADATA, handler) || []),
        ];
        expect(guards).toContain(PermissionsGuard);
      }
    });
  }
});
