// Postgres persistence for SMART on FHIR servers: connections (sealed
// tokens), pending_auth (code + PKCE handoff from the public api to the
// no-ingress worker), fhir_resources (jsonb cache), sync_runs.
// pg is an optional peer dependency; only its types are imported here.
import type pg from "pg";
import { z } from "zod";

import type { createSealer } from "../crypto.js";
import { SmartHttpError, sleep } from "./http.js";
import { defaultLogger, type SmartLogger } from "./log.js";
import { jsonObject, nullableString, queryRows } from "./rows.js";

export type Queryable = Pick<pg.Pool, "query" | "connect">;
export type Sealer = ReturnType<typeof createSealer>;

export interface SmartTableNames {
  connections: string;
  pendingAuth: string;
  resources: string;
  syncRuns: string;
}

/** Table names, optionally prefixed (e.g. "smart_"). */
export function smartTableNames(prefix = ""): SmartTableNames {
  if (!/^[a-z_][a-z0-9_]*$/.test(prefix) && prefix !== "") {
    throw new Error("Invalid table prefix");
  }
  return {
    connections: `${prefix}connections`,
    pendingAuth: `${prefix}pending_auth`,
    resources: `${prefix}fhir_resources`,
    syncRuns: `${prefix}sync_runs`,
  };
}

/** NOTIFY channel the api signals when a callback stores a code. */
export const PENDING_AUTH_CHANNEL = "smart_fhir_pending_auth";

/** Idempotent DDL for the four tables. */
export function smartFhirSchemaSql(prefix = ""): string {
  const t = smartTableNames(prefix);
  return `
CREATE TABLE IF NOT EXISTS ${t.connections} (
  id                 text PRIMARY KEY,
  label              text,
  fhir_base_url      text NOT NULL,
  client_id          text,
  patient_id         text,
  fhir_user          text,
  scope              text,
  status             text NOT NULL DEFAULT 'pending',
  tokens_sealed      text,
  token_version      integer NOT NULL DEFAULT 0,
  access_expires_at  timestamptz,
  refresh_expires_at timestamptz,
  last_refreshed_at  timestamptz,
  last_sync_at       timestamptz,
  last_error         text,
  metadata           jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS ${t.pendingAuth} (
  state          text PRIMARY KEY,
  connection_id  text NOT NULL,
  fhir_base_url  text NOT NULL,
  redirect_uri   text NOT NULL,
  code_verifier  text NOT NULL,
  code           text,
  error          text,
  metadata       jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at     timestamptz NOT NULL DEFAULT now(),
  completed_at   timestamptz,
  expires_at     timestamptz NOT NULL DEFAULT now() + interval '15 minutes'
);
CREATE TABLE IF NOT EXISTS ${t.syncRuns} (
  id           bigserial PRIMARY KEY,
  source       text NOT NULL,
  trigger      text NOT NULL DEFAULT 'scheduled',
  status       text NOT NULL DEFAULT 'running',
  counts       jsonb NOT NULL DEFAULT '{}'::jsonb,
  errors       jsonb NOT NULL DEFAULT '{}'::jsonb,
  started_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz
);
CREATE INDEX IF NOT EXISTS ${t.syncRuns}_source_idx
  ON ${t.syncRuns} (source, started_at DESC);
CREATE TABLE IF NOT EXISTS ${t.resources} (
  source         text NOT NULL,
  resource_type  text NOT NULL,
  resource_id    text NOT NULL,
  resource       jsonb NOT NULL,
  text           text,
  last_updated   timestamptz,
  effective_at   timestamptz,
  sync_run_id    bigint,
  fetched_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source, resource_type, resource_id)
);
CREATE INDEX IF NOT EXISTS ${t.resources}_type_date_idx
  ON ${t.resources} (resource_type, effective_at DESC);
CREATE INDEX IF NOT EXISTS ${t.resources}_resource_gin
  ON ${t.resources} USING gin (resource jsonb_path_ops);
`;
}

/** Runs the DDL (wrap in withAdvisoryLock from "@shcallaway/mcp-kit/db"). */
export async function migrateSmartFhir(
  pool: Pick<pg.Pool, "query">,
  prefix = "",
): Promise<void> {
  await pool.query(smartFhirSchemaSql(prefix));
}

// ---------------------------------------------------------------------------
// pending_auth: api writes, worker consumes
// ---------------------------------------------------------------------------

export interface PendingAuth {
  state: string;
  connectionId: string;
  fhirBaseUrl: string;
  redirectUri: string;
  codeVerifier: string;
  code: string | null;
  error: string | null;
  metadata: Record<string, unknown>;
}

const pendingRowSchema = z
  .object({
    state: z.string(),
    connection_id: z.string(),
    fhir_base_url: z.string(),
    redirect_uri: z.string(),
    code_verifier: z.string(),
    code: nullableString,
    error: nullableString,
    metadata: jsonObject.nullish().transform((v) => v ?? {}),
  })
  .transform(
    (r): PendingAuth => ({
      state: r.state,
      connectionId: r.connection_id,
      fhirBaseUrl: r.fhir_base_url,
      redirectUri: r.redirect_uri,
      codeVerifier: r.code_verifier,
      code: r.code,
      error: r.error,
      metadata: r.metadata,
    }),
  );

const idRowSchema = z.object({ id: z.string() });

export function createPendingAuthStore(pool: Queryable, prefix = "") {
  const t = smartTableNames(prefix);
  return {
    /** /connect: remember state + PKCE verifier (15-minute TTL). */
    async create(
      p: Omit<PendingAuth, "code" | "error" | "metadata"> & {
        metadata?: Record<string, unknown>;
      },
    ): Promise<void> {
      await pool.query(
        `INSERT INTO ${t.pendingAuth}
           (state, connection_id, fhir_base_url, redirect_uri, code_verifier, metadata)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          p.state,
          p.connectionId,
          p.fhirBaseUrl,
          p.redirectUri,
          p.codeVerifier,
          JSON.stringify(p.metadata ?? {}),
        ],
      );
    },

    /**
     * /callback: attach the one-time code (or OAuth error) to an unexpired,
     * not-yet-completed state and NOTIFY the worker. Returns the
     * connection id, or null for an unknown/expired/replayed state.
     */
    async complete(
      state: string,
      result: { code?: string; error?: string },
    ): Promise<string | null> {
      const rows = await queryRows(
        pool,
        z.object({ connection_id: z.string() }),
        `UPDATE ${t.pendingAuth}
            SET code = $2, error = $3, completed_at = now()
          WHERE state = $1 AND completed_at IS NULL AND expires_at > now()
          RETURNING connection_id`,
        [state, result.code ?? null, result.error ?? null],
      );
      const [row] = rows;
      if (row === undefined) return null;
      await pool.query(`SELECT pg_notify($1, '')`, [PENDING_AUTH_CHANNEL]);
      return row.connection_id;
    },

    /**
     * Worker: hands each completed row to `handle` and deletes it whether or
     * not `handle` succeeds (the code is single-use). Rows are locked with
     * SKIP LOCKED so two workers never exchange the same code. Expired
     * rows are purged.
     */
    async consumeCompleted(
      handle: (p: PendingAuth) => Promise<void>,
      logger: SmartLogger = defaultLogger,
    ): Promise<number> {
      await pool.query(
        `DELETE FROM ${t.pendingAuth} WHERE expires_at < now() - interval '1 hour'`,
      );
      let handled = 0;
      for (;;) {
        // Claim-and-delete in one statement: SKIP LOCKED keeps two workers
        // off the same row, and the single-use code is gone once claimed.
        const [pending] = await queryRows(
          pool,
          pendingRowSchema,
          `DELETE FROM ${t.pendingAuth}
            WHERE state = (
              SELECT state FROM ${t.pendingAuth}
               WHERE completed_at IS NOT NULL
               ORDER BY completed_at
               LIMIT 1
               FOR UPDATE SKIP LOCKED)
            RETURNING *`,
        );
        if (pending === undefined) return handled;
        handled++;
        try {
          await handle(pending);
        } catch (error) {
          logger("pending_auth.handle_failed", {
            connection: pending.connectionId,
            status:
              error instanceof SmartHttpError ? error.status : "exception",
          });
        }
      }
    },
  };
}

/**
 * Worker: LISTEN for callback notifications on a dedicated client and call
 * `onWake` (also every `pollMs` as a fallback for missed notifications and
 * reconnects). Returns a stop function.
 */
export function listenForPendingAuth(
  pool: Queryable,
  onWake: () => Promise<void> | void,
  options: { pollMs?: number; logger?: SmartLogger } = {},
): () => Promise<void> {
  return listenOnChannel(pool, PENDING_AUTH_CHANNEL, onWake, {
    ...options,
    event: "pending_auth",
  });
}

/**
 * LISTEN on `channel` with a dedicated client; calls `onWake` on every
 * notification, once on connect, and every `pollMs` (fallback for missed
 * notifications). Wakes are coalesced, never concurrent. Returns stop().
 */
export function listenOnChannel(
  pool: Queryable,
  channel: string,
  onWake: () => Promise<void> | void,
  options: { pollMs?: number; logger?: SmartLogger; event?: string } = {},
): () => Promise<void> {
  if (!/^[a-z_][a-z0-9_]*$/.test(channel)) throw new Error("Invalid channel");
  const event = options.event ?? channel;
  const log = options.logger ?? defaultLogger;
  const state = { stopped: false, again: false };
  let client: pg.PoolClient | null = null;
  let running = false;
  const shouldRerun = () => state.again && !state.stopped;
  const wake = async () => {
    if (running) {
      state.again = true;
      return;
    }
    running = true;
    try {
      do {
        state.again = false;
        await onWake();
      } while (shouldRerun());
    } catch (error) {
      log(`${event}.wake_failed`, {
        error: error instanceof SmartHttpError ? error.status : "exception",
      });
    } finally {
      running = false;
    }
  };
  const connect = async () => {
    while (!state.stopped) {
      try {
        client = await pool.connect();
        client.on("notification", () => void wake());
        client.on("error", () => {
          client?.release(true);
          client = null;
          if (!state.stopped) setTimeout(() => void connect(), 1000);
        });
        await client.query(`LISTEN ${channel}`);
        void wake();
        return;
      } catch {
        client?.release(true);
        client = null;
        await sleep(2000);
      }
    }
  };
  void connect();
  const timer = setInterval(() => void wake(), options.pollMs ?? 30_000);
  return async () => {
    state.stopped = true;
    clearInterval(timer);
    if (client) {
      await client.query(`UNLISTEN ${channel}`).catch(() => undefined);
      client.release();
      client = null;
    }
  };
}

// ---------------------------------------------------------------------------
// sync requests: api (sync_now tool) asks, worker syncs
// ---------------------------------------------------------------------------

/** NOTIFY channel for on-demand sync requests. */
export const SYNC_REQUEST_CHANNEL = "smart_fhir_sync_request";

/**
 * On-demand syncs. `request` marks connections (`metadata.sync_requested_at`)
 * and NOTIFYs; the worker `claim`s the marked ids (clearing the mark) and
 * syncs them. Marks survive a missed notification or a worker restart.
 */
export function createSyncRequests(pool: Queryable, prefix = "") {
  const t = smartTableNames(prefix);
  return {
    /** `connectionId` null = every active connection. Returns ids marked. */
    async request(connectionId: string | null): Promise<string[]> {
      const rows = await queryRows(
        pool,
        idRowSchema,
        `UPDATE ${t.connections}
            SET metadata = metadata || jsonb_build_object('sync_requested_at', now())
          WHERE status = 'active' AND ($1::text IS NULL OR id = $1)
          RETURNING id`,
        [connectionId],
      );
      if (rows.length > 0) {
        await pool.query(`SELECT pg_notify($1, '')`, [SYNC_REQUEST_CHANNEL]);
      }
      return rows.map((r) => r.id);
    },

    /** Worker: ids with a pending request; clears the marks. */
    async claim(): Promise<string[]> {
      const rows = await queryRows(
        pool,
        idRowSchema,
        `UPDATE ${t.connections}
            SET metadata = metadata - 'sync_requested_at'
          WHERE metadata ? 'sync_requested_at'
          RETURNING id`,
      );
      return rows.map((r) => r.id);
    },
  };
}

/** Worker: wake on sync requests (see listenOnChannel). */
export function listenForSyncRequests(
  pool: Queryable,
  onWake: () => Promise<void> | void,
  options: { pollMs?: number; logger?: SmartLogger } = {},
): () => Promise<void> {
  return listenOnChannel(pool, SYNC_REQUEST_CHANNEL, onWake, {
    ...options,
    event: "sync_request",
  });
}
