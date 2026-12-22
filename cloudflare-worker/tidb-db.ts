import { connect, type Config, type FullResult } from "@tidbcloud/serverless";

type QueryResult = [any, undefined];

/** Preserve the mysql2 result and transaction shape used by the Worker. */
export function createTidbDb(databaseUrl: string, fetcher?: Config["fetch"], disposableTestSchema?: string) {
  let target: URL;
  try { target = new URL(databaseUrl); }
  catch { throw new Error("DATABASE_URL is not configured"); }
  if (target.protocol !== "mysql:" ||
      target.hostname !== "gateway01.ap-northeast-1.prod.aws.tidbcloud.com" ||
      target.port !== "4000" ||
      (target.pathname !== "/dosebuddy" &&
        !(disposableTestSchema && /^dosebuddy_tidb_smoke_[0-9a-f]{8}$/.test(disposableTestSchema) &&
          target.pathname === `/${disposableTestSchema}`)) ||
      !target.username || !target.password || target.search || target.hash) {
    throw new Error("DATABASE_URL is not configured");
  }

  // The HTTP driver does not use the URL's TCP port. TiDB Cloud derives its
  // HTTPS SQL endpoint from the hostname in the connection URL.
  const connection = connect({
    url: databaseUrl,
    fullResult: true,
    ...(fetcher ? { fetch: fetcher } : {}),
    decoders: {
      BIGINT: safeInteger,
      "UNSIGNED BIGINT": safeInteger,
      DATETIME: utcDate,
      TIMESTAMP: utcDate
    }
  });
  let transaction: Awaited<ReturnType<typeof connection.begin>> | undefined;

  return {
    async query(statement: string, values: unknown[] = []): Promise<QueryResult> {
      try {
        const result = (await (transaction ?? connection).execute(statement, values)) as FullResult;
        if (/^\s*(?:SELECT|SHOW|DESCRIBE|EXPLAIN|WITH)\b/i.test(statement)) {
          return [result.rows ?? [], undefined];
        }
        return [{
          affectedRows: Number(result.rowsAffected ?? 0),
          insertId: Number(result.lastInsertId ?? 0)
        }, undefined];
      } catch (error) {
        throw mysqlCompatibleError(error);
      }
    },
    async beginTransaction() {
      if (transaction) throw new Error("Transaction already active");
      try { transaction = await connection.begin(); }
      catch (error) { throw mysqlCompatibleError(error); }
    },
    async commit() {
      if (!transaction) throw new Error("No active transaction");
      const active = transaction;
      try { await active.commit(); transaction = undefined; }
      catch (error) { throw mysqlCompatibleError(error); }
    },
    async rollback() {
      if (!transaction) return;
      const active = transaction;
      transaction = undefined;
      try { await active.rollback(); }
      catch (error) { throw mysqlCompatibleError(error); }
    },
    async end() {
      // Stateless HTTP queries have no socket to close. Roll back an unfinished
      // interactive transaction so early route exits cannot leave it open.
      if (transaction) await this.rollback();
    }
  };
}

function safeInteger(value: string): number | string {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : value;
}

function utcDate(value: string): Date {
  return new Date(value.replace(" ", "T") + "Z");
}

function mysqlCompatibleError(error: unknown): unknown {
  if (!error || typeof error !== "object") return error;
  const e = error as Error & { details?: { code?: string | number; message?: string }; code?: string; errno?: number };
  const rawCode = e.details?.code;
  // TiDB Cloud's HTTP SQL endpoint can wrap MySQL errors in 61100002.
  // Match the specific server condition before giving existing Worker routes
  // a mysql2-style code; 61100002 alone is not a duplicate or retry signal.
  const wrappedMessage = Number(rawCode) === 61100002 ? String(e.details?.message ?? e.message ?? "") : "";
  const wrappedNumber = Number(/\b(?:ERROR\s+)?(1054|1062|1146|1205|1213)\s*\([0-9A-Z]{5}\)/i.exec(wrappedMessage)?.[1]);
  const codeNumber = wrappedNumber || (Number(rawCode) === 61100002
    ? /\bunknown column\b/i.test(wrappedMessage) ? 1054
    : /\bduplicate entry\b/i.test(wrappedMessage) ? 1062
    : /\btable\b.*\bdoesn't exist\b/i.test(wrappedMessage) ? 1146
    : /\bdeadlock\b/i.test(wrappedMessage) ? 1213
    : /\block wait timeout\b/i.test(wrappedMessage) ? 1205 : 0
    : Number(rawCode));
  const names: Record<number, string> = {
    1054: "ER_BAD_FIELD_ERROR",
    1062: "ER_DUP_ENTRY",
    1146: "ER_NO_SUCH_TABLE",
    1205: "ER_LOCK_WAIT_TIMEOUT",
    1213: "ER_LOCK_DEADLOCK"
  };
  if (names[codeNumber]) {
    e.code = names[codeNumber];
    e.errno = codeNumber;
  } else if (typeof rawCode === "string" && rawCode.startsWith("ER_")) {
    e.code = rawCode;
  }
  return e;
}
