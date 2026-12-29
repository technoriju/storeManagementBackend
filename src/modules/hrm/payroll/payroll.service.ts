import { Injectable, NotFoundException } from "@nestjs/common";
import { assertYearOpen } from "../../../common/financial-year";
import { PrismaService } from "../../../infrastructure/data-access/prisma/prisma.service";
import { requestContext } from "../../../common/request-context";
import { normalizePaymentMethod } from "../../payments/payment-types";
import {
  accountForMethod,
  moveAccount,
} from "../../payments/payment-account.helper";
import { CreatePayrollDto, MarkPayrollPaidDto } from "./dto/payroll.dto";

@Injectable()
export class PayrollService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * A paid salary is an expense, so it reaches Profit & Loss, cash flow and the bank account the
   * same way. One expense per slip (unique payrollId).
   */
  private async recordSalaryExpense(tx: any, slip: any) {
    if (!(Number(slip.netSalary) > 0)) return;
    await assertYearOpen(tx, slip.paymentDate);
    const branch = await tx.branch.findFirst({ where: { deletedAt: null } });
    const userId =
      requestContext.getStore()?.userId ?? (await tx.user.findFirst())?.id;
    if (!branch || !userId) return;
    const method = normalizePaymentMethod(
      String(slip.paymentMethod || "BANK").replace(/_/g, " "),
    );
    const amount = Number(Number(slip.netSalary).toFixed(2));
    const bankAccountId = await accountForMethod(tx, method);
    await moveAccount(tx, bankAccountId, -amount);
    await tx.expense.create({
      data: {
        payrollId: slip.id,
        amount,
        category: "Salaries & Wages",
        description: `Salary ${slip.month} ${slip.year} - ${slip.employeeName || ""}`,
        reference: `SALARY-${slip.id}`,
        expenseDate: slip.paymentDate,
        paymentMethod: method,
        bankAccountId,
        branchId: branch.id,
        userId,
      },
    });
  }

  async create(dto: CreatePayrollDto) {
    const emp = await this.prisma.employee.findUnique({
      where: { id: dto.employeeId },
      include: { department: true, designation: true },
    });
    if (!emp) {
      throw new NotFoundException(`Employee ${dto.employeeId} not found`);
    }

    const basicSalary = Number(dto.basicSalary || emp.salary || 0);
    const allowances = Number(dto.allowances || 0);
    const deductions = Number(dto.deductions || 0);
    const netSalary =
      dto.netSalary !== undefined
        ? Number(dto.netSalary)
        : Math.max(0, basicSalary + allowances - deductions);

    const paid = dto.status === "PAID";
    return this.prisma.$transaction(async (tx) => {
      const slip = await tx.payroll.create({
        data: {
          ...(paid ? { paymentDate: new Date() } : {}),
          employeeId: dto.employeeId,
          employeeName: `${emp.firstName} ${emp.lastName}`.trim(),
          departmentName: emp.department?.name || emp.departmentName,
          designationName: emp.designation?.name || emp.designationName,
          month: dto.month,
          year: dto.year,
          basicSalary,
          allowances,
          deductions,
          netSalary,
          status: dto.status || "GENERATED",
          notes: dto.notes,
          deviceId: dto.deviceId,
        },
        include: {
          employee: true,
        },
      });
      if (paid) await this.recordSalaryExpense(tx, slip);
      return slip;
    });
  }

  async findAll(params?: {
    month?: string;
    year?: number;
    status?: string;
    employeeId?: number;
  }) {
    const where: any = { deletedAt: null };
    if (params?.month) where.month = params.month;
    if (params?.year) where.year = params.year;
    if (params?.status && params.status !== "ALL") where.status = params.status;
    if (params?.employeeId) where.employeeId = params.employeeId;

    return this.prisma.payroll.findMany({
      where,
      include: {
        employee: {
          select: {
            id: true,
            employeeCode: true,
            firstName: true,
            lastName: true,
            email: true,
          },
        },
      },
      orderBy: { id: "desc" },
    });
  }

  async findOne(id: number) {
    const slip = await this.prisma.payroll.findFirst({
      where: { id, deletedAt: null },
      include: {
        employee: true,
      },
    });
    if (!slip) {
      throw new NotFoundException(`Payroll record ${id} not found`);
    }
    return slip;
  }

  async markPaid(id: number, dto: MarkPayrollPaidDto) {
    const slip = await this.prisma.payroll.findFirst({
      where: { id, deletedAt: null },
    });
    if (!slip) {
      throw new NotFoundException(`Payroll record ${id} not found`);
    }

    return this.prisma.$transaction(async (tx) => {
      // Claim the slip: pressed twice, or sent again after a lost answer, it is paid once
      const claimed = await tx.payroll.updateMany({
        where: { id, deletedAt: null, status: { not: "PAID" } },
        data: {
          status: "PAID",
          paymentDate: dto.paymentDate ? new Date(dto.paymentDate) : new Date(),
          paymentMethod: dto.paymentMethod || "BANK_TRANSFER",
          version: { increment: 1 },
        },
      });
      const paid = await tx.payroll.findUnique({ where: { id } });
      if (claimed.count === 1) await this.recordSalaryExpense(tx, paid);
      return paid;
    });
  }

  async remove(id: number) {
    const slip = await this.prisma.payroll.findFirst({
      where: { id, deletedAt: null },
    });
    if (!slip) {
      throw new NotFoundException(`Payroll record ${id} not found`);
    }

    return this.prisma.$transaction(async (tx) => {
      const expense = await tx.expense.findFirst({
        where: { payrollId: id, deletedAt: null },
      });
      if (expense) {
        await assertYearOpen(tx, expense.expenseDate);
        await moveAccount(
          tx,
          expense.bankAccountId,
          Number(expense.amount),
          expense.createdAt,
        );
        await tx.expense.update({
          where: { id: expense.id },
          data: {
            deletedAt: new Date(),
            status: "DELETED",
            version: { increment: 1 },
          },
        });
      }
      return tx.payroll.update({
        where: { id },
        data: { deletedAt: new Date() },
      });
    });
  }
}
