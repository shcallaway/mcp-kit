// Postgres persistence for SMART on FHIR connections: sealed OAuth tokens, the
// refresh-under-row-lock flow and token-free connection views.
// pg is an optional peer dependency; only its types are imported here.
import type pg from "pg";
import { z } from "zod";

import { hasText } from "../text.js";
import { SmartHttpError } from "./http.js";
import { defaultLogger, type SmartLogger } from "./log.js";
import { jsonObject, nullableDate, nullableString, queryRows } from "./rows.js";
import {
  type Queryable,
  type Sealer,
  type SmartTableNames,
  smartTableNames,
} from "./store.js";
import { accessTokenExpired, needsReconnect } from "./token.js";
import type { SmartTokenSet } from "./types.js";

// ---------------------------------------------------------------------------
// connections + sealed tokens
// ---------------------------------------------------------------------------

export type ConnectionStatus =
  | "pending"
  | "active"
  | "needs_reconnect"
  | "error"
  | "revoked";

/** Token-free view of a connection (safe to return from a status tool). */
export interface ConnectionInfo {
  id: string;
  label: string | null;
  fhirBaseUrl: string;
  patientId: string | null;
  status: ConnectionStatus;
  scope: string | null;
  accessExpiresAt: Date | null;
  refreshExpiresAt: Date | null;
  lastRefreshedAt: Date | null;
  lastSyncAt: Date | null;
  lastError: string | null;
  metadata: Record<string, unknown>;
}

const connectionRowSchema = z
  .object({
    id: z.string(),
    label: nullableString,
    fhir_base_url: z.string(),
    patient_id: nullableString,
    status: z.enum(["pending", "active", "needs_reconnect", "error", "revoked"]),
    scope: nullableString,
    access_expires_at: nullableDate,
    refresh_expires_at: nullableDate,
    last_refreshed_at: nullableDate,
    last_sync_at: nullableDate,
    last_error: nullableString,
    metadata: jsonObject.nullish().transform((v) => v ?? {}),
  })
  .transform(
    (r): ConnectionInfo => ({
      id: r.id,
      label: r.label,
      fhirBaseUrl: r.fhir_base_url,
      patientId: r.patient_id,
      status: r.status,
      scope: r.scope,
      accessExpiresAt: r.access_expires_at,
      refreshExpiresAt: r.refresh_expires_at,
      lastRefreshedAt: r.last_refreshed_at,
      lastSyncAt: r.last_sync_at,
      lastError: r.last_error,
      metadata: r.metadata,
    }),
  );

const sealedRowSchema = z.object({ tokens_sealed: nullableString });

const nullableNumber = z
  .number()
  .nullish()
  .transform((v) => v ?? null);
const tokenSetSchema = z.object({
  accessToken: z.string(),
  tokenType: z.string(),
  expiresAt: nullableNumber,
  refreshToken: nullableString,
  refreshExpiresAt: nullableNumber,
  scope: z.string().default(""),
  patient: nullableString,
  encounter: nullableString,
  idToken: nullableString,
  fhirUser: nullableString,
  issuedAt: z.number().default(0),
});

/** Opens a sealed token blob and checks its shape. */
function openTokens(
  sealer: Sealer,
  sealed: string,
  id: string,
): SmartTokenSet {
  return tokenSetSchema.parse(JSON.parse(sealer.open(sealed, tokenAad(id))));
}

/** AAD binding a sealed token blob to its connection row. */
export function tokenAad(connectionId: string): string {
  return `smart-fhir:connection:${connectionId}`;
}

const toDate = (ms: number | null) => (ms === null ? null : new Date(ms));

/** OAuth errors that mean the refresh token is dead. */
const RECONNECT_ERRORS = new Set(["invalid_grant", "unauthorized_client"]);

/** What every token-store query needs. */
interface TokenStoreContext {
  pool: Queryable;
  sealer: Sealer;
  t: SmartTableNames;
  log: SmartLogger;
}

const tokenColumns = (tokens: SmartTokenSet) => [
  toDate(tokens.expiresAt),
  toDate(tokens.refreshExpiresAt),
  tokens.patient,
  tokens.fhirUser,
  tokens.scope,
];

async function writeTokens(
  { sealer, t }: TokenStoreContext,
  q: Pick<pg.PoolClient, "query">,
  id: string,
  tokens: SmartTokenSet,
) {
  await q.query(
    `UPDATE ${t.connections}
        SET tokens_sealed = $2, token_version = token_version + 1,
            access_expires_at = $3, refresh_expires_at = $4,
            patient_id = COALESCE($5, patient_id),
            fhir_user = COALESCE($6, fhir_user),
            scope = $7, status = 'active', last_error = NULL,
            last_refreshed_at = now(), updated_at = now()
      WHERE id = $1`,
    [
      id,
      sealer.seal(JSON.stringify(tokens), tokenAad(id)),
      ...tokenColumns(tokens),
    ],
  );
}

async function loadTokens(
  { pool, sealer, t }: TokenStoreContext,
  id: string,
): Promise<SmartTokenSet | null> {
  const [row] = await queryRows(
    pool,
    sealedRowSchema,
    `SELECT tokens_sealed FROM ${t.connections} WHERE id = $1`,
    [id],
  );
  const sealed = row?.tokens_sealed;
  return hasText(sealed) ? openTokens(sealer, sealed, id) : null;
}

/** Records a failed refresh (dead refresh token or transient error) and logs it. */
async function recordRefreshFailure(
  { t, log }: TokenStoreContext,
  client: pg.PoolClient,
  id: string,
  error: unknown,
): Promise<void> {
  const code = error instanceof SmartHttpError ? error.oauthError : "";
  const dead = hasText(code) ? RECONNECT_ERRORS.has(code) : false;
  await client.query(
    `UPDATE ${t.connections} SET status = $2, last_error = $3,
       updated_at = now() WHERE id = $1`,
    [
      id,
      dead ? "needs_reconnect" : "error",
      `refresh failed: ${error instanceof SmartHttpError ? `${error.status} ${code ?? ""}`.trim() : "exception"}`,
    ],
  );
  await client.query("COMMIT");
  log("tokens.refresh_failed", {
    connection: id,
    status: error instanceof SmartHttpError ? error.status : null,
    reconnect: dead,
  });
}

/** How a caller judges a token usable and refreshes one that is not. */
interface RefreshSteps {
  usable: (tokens: SmartTokenSet) => boolean;
  refresh: (tokens: SmartTokenSet) => Promise<SmartTokenSet>;
}

interface AccessToken {
  accessToken: string;
  tokens: SmartTokenSet;
}

/**
 * The refresh transaction: lock the row, re-check (another caller may have
 * refreshed while we waited), refresh, persist the rotated set, commit.
 */
async function refreshLocked(
  ctx: TokenStoreContext,
  client: pg.PoolClient,
  id: string,
  { usable, refresh }: RefreshSteps,
): Promise<AccessToken> {
  const { sealer, t, log } = ctx;
  await client.query("BEGIN");
  const [row] = await queryRows(
    client,
    sealedRowSchema,
    `SELECT tokens_sealed, token_version FROM ${t.connections}
      WHERE id = $1 FOR UPDATE`,
    [id],
  );
  const sealed = row?.tokens_sealed;
  if (!hasText(sealed)) {
    await client.query("ROLLBACK");
    throw new SmartHttpError(`Connection ${id} has no tokens`, 401);
  }
  const tokens = openTokens(sealer, sealed, id);
  // Another caller may have refreshed while we waited for the lock.
  if (usable(tokens)) {
    await client.query("COMMIT");
    return { accessToken: tokens.accessToken, tokens };
  }
  if (needsReconnect(tokens)) {
    await client.query(
      `UPDATE ${t.connections} SET status = 'needs_reconnect',
         last_error = 'refresh token missing or expired', updated_at = now()
       WHERE id = $1`,
      [id],
    );
    await client.query("COMMIT");
    throw new SmartHttpError(`Connection ${id} needs reconnect`, 401);
  }
  let next: SmartTokenSet;
  try {
    next = await refresh(tokens);
  } catch (error) {
    await recordRefreshFailure(ctx, client, id, error);
    throw error;
  }
  await writeTokens(ctx, client, id, next);
  await client.query("COMMIT");
  log("tokens.refreshed", {
    connection: id,
    rotated: next.refreshToken !== tokens.refreshToken,
  });
  return { accessToken: next.accessToken, tokens: next };
}

/** Connection rows and their sealed tokens. */
function tokenPersistence(ctx: TokenStoreContext) {
  const { pool, t, log } = ctx;
  return {
    /** Create or update a connection row (no tokens). */
    async upsertConnection(c: {
      id: string;
      fhirBaseUrl: string;
      label?: string | null;
      clientId?: string | null;
      metadata?: Record<string, unknown>;
    }): Promise<void> {
      await pool.query(
        `INSERT INTO ${t.connections} (id, fhir_base_url, label, client_id, metadata)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (id) DO UPDATE
           SET fhir_base_url = EXCLUDED.fhir_base_url,
               label = COALESCE(EXCLUDED.label, ${t.connections}.label),
               client_id = COALESCE(EXCLUDED.client_id, ${t.connections}.client_id),
               metadata = ${t.connections}.metadata || EXCLUDED.metadata,
               updated_at = now()`,
        [
          c.id,
          c.fhirBaseUrl,
          c.label ?? null,
          c.clientId ?? null,
          JSON.stringify(c.metadata ?? {}),
        ],
      );
    },

    /** Persist a fresh token set (after the code exchange). */
    async saveTokens(id: string, tokens: SmartTokenSet): Promise<void> {
      await writeTokens(ctx, pool, id, tokens);
      log("tokens.saved", { connection: id });
    },

    loadTokens(id: string): Promise<SmartTokenSet | null> {
      return loadTokens(ctx, id);
    },

    /**
     * A valid access token for `id`. When it's within `skewMs` of expiry, or
     * equals `rejected` (the token a server just answered 401 to), refreshes
     * under a row lock (SELECT ... FOR UPDATE) and persists the
     * rotated set in the same transaction, so concurrent callers never
     * replay a single-use refresh token and a rotated token is never
     * dropped. A dead refresh token marks the connection needs_reconnect.
     */
    async getAccessToken(
      id: string,
      refresh: (tokens: SmartTokenSet) => Promise<SmartTokenSet>,
      opts: { skewMs?: number; rejected?: string } = {},
    ): Promise<AccessToken> {
      const skew = opts.skewMs ?? 120_000;
      const usable = (tk: SmartTokenSet) =>
        !accessTokenExpired(tk, skew) && tk.accessToken !== opts.rejected;
      const current = await loadTokens(ctx, id);
      if (current && usable(current)) {
        return { accessToken: current.accessToken, tokens: current };
      }
      const client = await pool.connect();
      try {
        return await refreshLocked(ctx, client, id, { usable, refresh });
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },
  };
}

/** Status changes, token-free reads and deletion of connections. */
function connectionQueries({ pool, t }: TokenStoreContext) {
  return {
    async setStatus(
      id: string,
      status: ConnectionStatus,
      lastError: string | null = null,
    ): Promise<void> {
      await pool.query(
        `UPDATE ${t.connections} SET status = $2, last_error = $3,
           updated_at = now() WHERE id = $1`,
        [id, status, lastError],
      );
    },

    async get(id: string): Promise<ConnectionInfo | null> {
      const [row] = await queryRows(
        pool,
        connectionRowSchema,
        `SELECT * FROM ${t.connections} WHERE id = $1`,
        [id],
      );
      return row ?? null;
    },

    async list(): Promise<ConnectionInfo[]> {
      return queryRows(
        pool,
        connectionRowSchema,
        `SELECT * FROM ${t.connections} ORDER BY id`,
      );
    },

    /**
     * Connections that need attention: not active, or whose refresh token
     * (persistent access) ends within `withinMs` (default 7 days).
     */
    async needingAttention(
      withinMs = 7 * 86_400_000,
    ): Promise<ConnectionInfo[]> {
      return queryRows(
        pool,
        connectionRowSchema,
        `SELECT * FROM ${t.connections}
          WHERE status <> 'active'
             OR (refresh_expires_at IS NOT NULL
                 AND refresh_expires_at < now() + ($1::bigint * interval '1 millisecond'))
          ORDER BY id`,
        [withinMs],
      );
    },

    /** Drops tokens and the cached records for a connection. */
    async deleteConnection(id: string): Promise<void> {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(`DELETE FROM ${t.resources} WHERE source = $1`, [
          id,
        ]);
        await client.query(`DELETE FROM ${t.syncRuns} WHERE source = $1`, [id]);
        await client.query(`DELETE FROM ${t.connections} WHERE id = $1`, [id]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },
  };
}

export function createTokenStore(options: {
  pool: Queryable;
  /** createSealer(TOKEN_ENCRYPTION_KEY): AES-256-GCM, worker-only key. */
  sealer: Sealer;
  prefix?: string;
  logger?: SmartLogger;
}) {
  const ctx: TokenStoreContext = {
    pool: options.pool,
    sealer: options.sealer,
    t: smartTableNames(options.prefix),
    log: options.logger ?? defaultLogger,
  };
  return { ...tokenPersistence(ctx), ...connectionQueries(ctx) };
}

export type TokenStore = ReturnType<typeof createTokenStore>;
