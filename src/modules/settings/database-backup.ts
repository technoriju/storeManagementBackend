import { Prisma } from "@prisma/client";

/** Rows read at once, and the longest statement written: MySQL accepts 1 MB unless it is set up otherwise. */
const ROWS = 1000;
const STATEMENT = 500_000;

/** Only the structure of these is saved: whoever has the file could use the logins in it. */
const WITHOUT_ROWS = ["refreshtoken"];

const name = (s: string) => "`" + s.replace(/`/g, "``") + "`";

/**
 * The whole database as SQL text that `mysql` or phpMyAdmin can read in again. Made with queries, so
 * it needs no program on the server. All tables are read in one transaction: the state of one moment.
 */
export async function writeBackup(
  prisma: any,
  write: (text: string) => Promise<void>,
): Promise<void> {
  await prisma.$transaction(
    async (tx: any) => {
      const columns: { t: string; c: string; type: string; pk: any }[] =
        await tx.$queryRawUnsafe(
          `SELECT c.TABLE_NAME AS t, c.COLUMN_NAME AS c, c.DATA_TYPE AS type, c.COLUMN_KEY = 'PRI' AS pk
           FROM information_schema.COLUMNS c
           JOIN information_schema.TABLES b ON b.TABLE_SCHEMA = c.TABLE_SCHEMA AND b.TABLE_NAME = c.TABLE_NAME
           WHERE c.TABLE_SCHEMA = DATABASE() AND b.TABLE_TYPE = 'BASE TABLE'
           ORDER BY c.TABLE_NAME, c.ORDINAL_POSITION`,
        );
      const tables = [...new Set(columns.map((x) => x.t))];
      await write(
        `-- Backup of ${tables.length} tables, ${new Date().toISOString()}\n` +
          "SET NAMES utf8mb4;\nSET FOREIGN_KEY_CHECKS=0;\nSET UNIQUE_CHECKS=0;\nSET SQL_MODE='NO_AUTO_VALUE_ON_ZERO';\n",
      );
      for (const table of tables) {
        const own = columns.filter((x) => x.t === table);
        const [created] = await tx.$queryRawUnsafe(
          `SHOW CREATE TABLE ${name(table)}`,
        );
        // Second column: the statement. Its name is not the same in every version
        await write(
          `\nDROP TABLE IF EXISTS ${name(table)};\n${Object.values(created)[1]};\n`,
        );
        // MySQL on Windows has table names in small letters
        if (WITHOUT_ROWS.includes(table.toLowerCase())) continue;

        // MySQL itself writes every value as an SQL text, so nothing is changed on the way
        const values = own.map(({ c, type }) =>
          /blob|binary|bit/i.test(type)
            ? `IF(${name(c)} IS NULL, 'NULL', CONCAT('x''', HEX(${name(c)}), ''''))`
            : `QUOTE(${name(c)})`,
        );
        const keys = own.filter((x) => Number(x.pk));
        const order = (keys.length ? keys : own).map((x) => name(x.c));
        const select = `SELECT CONCAT('(', CONCAT_WS(',', ${values.join(", ")}), ')') AS v
          FROM ${name(table)} ORDER BY ${order.join(", ")} LIMIT ${ROWS} OFFSET `;
        const insert = `INSERT INTO ${name(table)} (${own.map((x) => name(x.c)).join(", ")}) VALUES\n`;
        for (let offset = 0; ; offset += ROWS) {
          const rows: { v: string | null }[] = await tx.$queryRawUnsafe(
            select + offset,
          );
          let part: string[] = [];
          let size = 0;
          const flush = async () => {
            if (part.length) await write(`${insert}${part.join(",\n")};\n`);
            part = [];
            size = 0;
          };
          for (const { v } of rows) {
            // MySQL gives NULL instead of a text that is too long
            if (v === null)
              throw new Error(`A row of ${table} is too large for the backup`);
            if (size + v.length > STATEMENT) await flush();
            part.push(v);
            size += v.length;
          }
          await flush();
          if (rows.length < ROWS) break;
        }
      }
      await write(
        "\nSET FOREIGN_KEY_CHECKS=1;\nSET UNIQUE_CHECKS=1;\n-- Backup complete\n",
      );
    },
    {
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
      timeout: 30 * 60_000,
      maxWait: 10_000,
    },
  );
}
