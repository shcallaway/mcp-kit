// Postgres helpers. Import from "@shcallaway/mcp-kit/db"; pg is an optional
// peer dependency, so the root entry point never loads it.
import pg from "pg";

// pg is CommonJS: take the constructor from the default export, which works on
// every pg 8.x (named ESM exports only exist in newer releases).
// oxlint-disable-next-line import/no-named-as-default-member -- pg's peer range includes 8.x releases without ESM named exports
const { Pool } = pg;

export interface PgPoolOptions extends pg.PoolConfig {
  /** Log scope for idle-client errors, e.g. "db". */
  label?: string;
}

/**
 * pg.Pool tuned for Railway: idle connections retire after 30s (Railway's
 * proxy silently drops idle sockets), connects fail fast after 10s, TCP
 * keepalive on, and an idle-client error listener so a dropped connection
 * can't crash the process as an uncaught exception.
 */
export function createPgPool(
  connectionString: string | undefined,
  options: PgPoolOptions = {},
): pg.Pool {
  const { label = "db", ...config } = options;
  const pool = new Pool({
    connectionString,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    keepAlive: true,
    ...config,
  });
  pool.on("error", (error) => {
    console.error(
      `[${label}] idle client error (connection dropped):`,
      error.message,
    );
  });
  return pool;
}

/**
 * Runs `fn` while holding a session advisory lock, so concurrent deploys
 * (api + worker pre-deploy migrations) serialize. A numeric lock is used
 * as-is; a string lock is hashed with Postgres hashtext().
 */
export async function withAdvisoryLock<T>(
  pool: pg.Pool,
  lock: number | string,
  fn: () => Promise<T>,
): Promise<T> {
  const sqlKey = typeof lock === "number" ? "$1::bigint" : "hashtext($1)";
  const client = await pool.connect();
  try {
    await client.query(`SELECT pg_advisory_lock(${sqlKey})`, [lock]);
    return await fn();
  } finally {
    await client
      .query(`SELECT pg_advisory_unlock(${sqlKey})`, [lock])
      .catch(() => undefined);
    client.release();
  }
}
