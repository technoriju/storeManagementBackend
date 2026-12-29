import { Injectable, OnModuleInit, OnModuleDestroy } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { auditTxBuffer, requestContext } from "../../../common/request-context";

/** MySQL deadlock (1213): P2034 from a Prisma query, P2010 from a raw one. */
const isDeadlock = (error: any): boolean =>
  error?.code === "P2034" ||
  (error?.code === "P2010" && String(error?.meta?.code) === "1213");

@Injectable()
export class PrismaService
  extends PrismaClient
  implements OnModuleInit, OnModuleDestroy
{
  constructor() {
    super({
      log: ["warn", "error"],
    });
  }

  async onModuleInit() {
    await this.$connect();
    this.wrapTransactions();

    // Audit Middleware
    this.$use(async (params, next) => {
      const result = await next(params);

      const auditModels = [
        "ProductPrice",
        "StockTransaction",
        "Sale",
        "SaleItem",
        "Purchase",
        "PurchaseItem",
        "Payment",
        "SalePayment",
        "PurchasePayment",
        "SaleReturn",
        "PurchaseReturn",
        "Customer",
        "Supplier",
        "Product",
        "BankAccount",
        "MoneyTransfer",
        "StockTransfer",
        "Warehouse",
        "Branch",
        "TaxRate",
        "Expense",
        "Income",
        "Setting",
        "Role",
        "RolePermission",
        "User",
      ];

      const writeActions = [
        "create",
        "update",
        "delete",
        "upsert",
        "createMany",
        "updateMany",
        "deleteMany",
      ];

      if (
        params.model &&
        auditModels.includes(params.model) &&
        writeActions.includes(params.action)
      ) {
        try {
          let entityId = "unknown";
          if (result && result.id) {
            entityId = result.id;
          } else if (params.args && params.args.where && params.args.where.id) {
            entityId = params.args.where.id;
          }

          const row = {
            userId: requestContext.getStore()?.userId ?? null,
            action: params.action,
            entityType: params.model,
            entityId: String(entityId),
            details: JSON.parse(
              JSON.stringify(params.args, (_k, v) =>
                typeof v === "bigint" ? v.toString() : v,
              ),
            ),
          };
          // Inside an interactive transaction: keep the row until the transaction commits, so a
          // rolled-back write is never logged as if it happened (audit AUD-01)
          const txBuffer = auditTxBuffer.getStore();
          if (txBuffer) txBuffer.rows.push(row);
          else await this.auditLog.create({ data: row });
        } catch (error) {
          console.error("Audit log failed:", error);
        }
      }
      return result;
    });
  }

  /**
   * Interactive transactions collect their audit rows and write them only after commit, and are
   * run again when the database picked them as the victim of a deadlock.
   * Array-form transactions are passed through unchanged.
   */
  private wrapTransactions() {
    const original = (this.$transaction as any).bind(this);
    (this as any).$transaction = async (arg: any, options?: any) => {
      if (typeof arg !== "function") return original(arg, options);
      let buffer = { rows: [] as any[] };
      const run = () => {
        buffer = { rows: [] };
        return auditTxBuffer.run(buffer, () => original(arg, options));
      };
      let result: any;
      for (let attempt = 1; ; attempt++) {
        try {
          result = await run();
          break;
        } catch (error) {
          // Two bills with the same products saved at the same moment: MySQL rolls one of them
          // back completely, so it is simply run again
          if (attempt >= 5 || !isDeadlock(error)) throw error;
          await new Promise((r) =>
            setTimeout(r, attempt * 40 + Math.random() * 60),
          );
        }
      }
      if (buffer.rows.length > 0) {
        try {
          await this.auditLog.createMany({ data: buffer.rows });
        } catch (error) {
          console.error("Audit log failed:", error);
        }
      }
      return result;
    };
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}
