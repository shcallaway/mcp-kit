// Postgres persistence for SMART on FHIR servers: connections (sealed
// tokens), pending_auth (code + PKCE handoff from the public api to the
// no-ingress worker), fhir_resources (jsonb cache), sync_runs.
// pg is an optional peer dependency; only its types are imported here.
import type pg from "pg";

import type { createSealer } from "../crypto.js";
import { SmartHttpError } from "./http.js";
import { defaultLogger, type SmartLogger } from "./log.js";
import { accessTokenExpired, needsReconnect } from "./token.js";
import type { FhirResource, SmartTokenSet } from "./types.js";

type Queryable = Pick<pg.Pool, "query" | "connect">;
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

function rowToPending(r: Record<string, unknown>): PendingAuth {
  return {
    state: r.state as string,
    connectionId: r.connection_id as string,
    fhirBaseUrl: r.fhir_base_url as string,
    redirectUri: r.redirect_uri as string,
    codeVerifier: r.code_verifier as string,
    code: (r.code as string | null) ?? null,
    error: (r.error as string | null) ?? null,
    metadata: (r.metadata as Record<string, unknown>) ?? {},
  };
}

export function createPendingAuthStore(pool: Queryable, prefix = "") {
  const t = smartTableNames(prefix);
  return {
    /** /connect: remember state + PKCE verifier (15-minute TTL). */
    async create(p: Omit<PendingAuth, "code" | "error">): Promise<void> {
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
      const { rows } = await pool.query(
        `UPDATE ${t.pendingAuth}
            SET code = $2, error = $3, completed_at = now()
          WHERE state = $1 AND completed_at IS NULL AND expires_at > now()
          RETURNING connection_id`,
        [state, result.code ?? null, result.error ?? null],
      );
      if (rows.length === 0) return null;
      await pool.query(`SELECT pg_notify($1, '')`, [PENDING_AUTH_CHANNEL]);
      return rows[0].connection_id as string;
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
        const { rows } = await pool.query(
          `DELETE FROM ${t.pendingAuth}
            WHERE state = (
              SELECT state FROM ${t.pendingAuth}
               WHERE completed_at IS NOT NULL
               ORDER BY completed_at
               LIMIT 1
               FOR UPDATE SKIP LOCKED)
            RETURNING *`,
        );
        const row = rows[0];
        if (!row) return handled;
        handled++;
        const pending = rowToPending(row);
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
  let stopped = false;
  let client: pg.PoolClient | null = null;
  let running = false;
  let again = false;
  const wake = async () => {
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      do {
        again = false;
        await onWake();
      } while (again && !stopped);
    } catch (error) {
      log(`${event}.wake_failed`, {
        error: error instanceof SmartHttpError ? error.status : "exception",
      });
    } finally {
      running = false;
    }
  };
  const connect = async () => {
    while (!stopped) {
      try {
        client = await pool.connect();
        client.on("notification", () => void wake());
        client.on("error", () => {
          client?.release(true);
          client = null;
          if (!stopped) setTimeout(() => void connect(), 1000);
        });
        await client.query(`LISTEN ${channel}`);
        void wake();
        return;
      } catch {
        client?.release(true);
        client = null;
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
  };
  void connect();
  const timer = setInterval(() => void wake(), options.pollMs ?? 30_000);
  return async () => {
    stopped = true;
    clearInterval(timer);
    if (client) {
      await client.query(`UNLISTEN ${channel}`).catch(() => {});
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
      const { rows } = await pool.query(
        `UPDATE ${t.connections}
            SET metadata = metadata || jsonb_build_object('sync_requested_at', now())
          WHERE status = 'active' AND ($1::text IS NULL OR id = $1)
          RETURNING id`,
        [connectionId],
      );
      if (rows.length) {
        await pool.query(`SELECT pg_notify($1, '')`, [SYNC_REQUEST_CHANNEL]);
      }
      return rows.map((r) => r.id as string);
    },

    /** Worker: ids with a pending request; clears the marks. */
    async claim(): Promise<string[]> {
      const { rows } = await pool.query(
        `UPDATE ${t.connections}
            SET metadata = metadata - 'sync_requested_at'
          WHERE metadata ? 'sync_requested_at'
          RETURNING id`,
      );
      return rows.map((r) => r.id as string);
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

function rowToInfo(r: Record<string, unknown>): ConnectionInfo {
  return {
    id: r.id as string,
    label: (r.label as string | null) ?? null,
    fhirBaseUrl: r.fhir_base_url as string,
    patientId: (r.patient_id as string | null) ?? null,
    status: r.status as ConnectionStatus,
    scope: (r.scope as string | null) ?? null,
    accessExpiresAt: (r.access_expires_at as Date | null) ?? null,
    refreshExpiresAt: (r.refresh_expires_at as Date | null) ?? null,
    lastRefreshedAt: (r.last_refreshed_at as Date | null) ?? null,
    lastSyncAt: (r.last_sync_at as Date | null) ?? null,
    lastError: (r.last_error as string | null) ?? null,
    metadata: (r.metadata as Record<string, unknown>) ?? {},
  };
}

/** AAD binding a sealed token blob to its connection row. */
export function tokenAad(connectionId: string): string {
  return `smart-fhir:connection:${connectionId}`;
}

const toDate = (ms: number | null) => (ms === null ? null : new Date(ms));

/** OAuth errors that mean the refresh token is dead. */
const RECONNECT_ERRORS = new Set(["invalid_grant", "unauthorized_client"]);

export function createTokenStore(options: {
  pool: Queryable;
  /** createSealer(TOKEN_ENCRYPTION_KEY): AES-256-GCM, worker-only key. */
  sealer: Sealer;
  prefix?: string;
  logger?: SmartLogger;
}) {
  const { pool, sealer } = options;
  const t = smartTableNames(options.prefix);
  const log = options.logger ?? defaultLogger;

  const tokenColumns = (tokens: SmartTokenSet) => [
    toDate(tokens.expiresAt),
    toDate(tokens.refreshExpiresAt),
    tokens.patient,
    tokens.fhirUser,
    tokens.scope,
  ];

  async function writeTokens(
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
      await writeTokens(pool, id, tokens);
      log("tokens.saved", { connection: id });
    },

    async loadTokens(id: string): Promise<SmartTokenSet | null> {
      const { rows } = await pool.query(
        `SELECT tokens_sealed FROM ${t.connections} WHERE id = $1`,
        [id],
      );
      const sealed = rows[0]?.tokens_sealed as string | undefined;
      return sealed ? JSON.parse(sealer.open(sealed, tokenAad(id))) : null;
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
    ): Promise<{ accessToken: string; tokens: SmartTokenSet }> {
      const skew = opts.skewMs ?? 120_000;
      const usable = (tk: SmartTokenSet) =>
        !accessTokenExpired(tk, skew) && tk.accessToken !== opts.rejected;
      const current = await this.loadTokens(id);
      if (current && usable(current)) {
        return { accessToken: current.accessToken, tokens: current };
      }
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const { rows } = await client.query(
          `SELECT tokens_sealed, token_version FROM ${t.connections}
            WHERE id = $1 FOR UPDATE`,
          [id],
        );
        const sealed = rows[0]?.tokens_sealed as string | undefined;
        if (!sealed) {
          await client.query("ROLLBACK");
          throw new SmartHttpError(`Connection ${id} has no tokens`, 401);
        }
        const tokens = JSON.parse(
          sealer.open(sealed, tokenAad(id)),
        ) as SmartTokenSet;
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
          const code = error instanceof SmartHttpError ? error.oauthError : "";
          const dead = code ? RECONNECT_ERRORS.has(code) : false;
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
          throw error;
        }
        await writeTokens(client, id, next);
        await client.query("COMMIT");
        log("tokens.refreshed", {
          connection: id,
          rotated: next.refreshToken !== tokens.refreshToken,
        });
        return { accessToken: next.accessToken, tokens: next };
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    },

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
      const { rows } = await pool.query(
        `SELECT * FROM ${t.connections} WHERE id = $1`,
        [id],
      );
      return rows[0] ? rowToInfo(rows[0]) : null;
    },

    async list(): Promise<ConnectionInfo[]> {
      const { rows } = await pool.query(
        `SELECT * FROM ${t.connections} ORDER BY id`,
      );
      return rows.map(rowToInfo);
    },

    /**
     * Connections that need attention: not active, or whose refresh token
     * (persistent access) ends within `withinMs` (default 7 days).
     */
    async needingAttention(
      withinMs = 7 * 86_400_000,
    ): Promise<ConnectionInfo[]> {
      const { rows } = await pool.query(
        `SELECT * FROM ${t.connections}
          WHERE status <> 'active'
             OR (refresh_expires_at IS NOT NULL
                 AND refresh_expires_at < now() + ($1::bigint * interval '1 millisecond'))
          ORDER BY id`,
        [withinMs],
      );
      return rows.map(rowToInfo);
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
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    },
  };
}

export type TokenStore = ReturnType<typeof createTokenStore>;

// ---------------------------------------------------------------------------
// fhir_resources cache + sync_runs
// ---------------------------------------------------------------------------

export interface CachedResource {
  source: string;
  resource: FhirResource;
  text: string | null;
  effectiveAt: Date | null;
  lastUpdated: Date | null;
}

export function createResourceCache(pool: Queryable, prefix = "") {
  const t = smartTableNames(prefix);
  return {
    async startRun(source: string, trigger = "scheduled"): Promise<number> {
      const { rows } = await pool.query(
        `INSERT INTO ${t.syncRuns} (source, trigger) VALUES ($1, $2) RETURNING id`,
        [source, trigger],
      );
      return Number(rows[0].id);
    },

    async finishRun(
      runId: number,
      result: {
        status: "ok" | "partial" | "error";
        counts: Record<string, number>;
        errors: Record<string, string | number>;
      },
    ): Promise<void> {
      const { rows } = await pool.query(
        `UPDATE ${t.syncRuns} SET status = $2, counts = $3, errors = $4,
            finished_at = now() WHERE id = $1 RETURNING source`,
        [
          runId,
          result.status,
          JSON.stringify(result.counts),
          JSON.stringify(result.errors),
        ],
      );
      if (rows[0] && result.status !== "error") {
        await pool.query(
          `UPDATE ${t.connections} SET last_sync_at = now(), updated_at = now()
            WHERE id = $1`,
          [rows[0].source],
        );
      }
    },

    async lastRuns(source: string, limit = 5) {
      const { rows } = await pool.query(
        `SELECT id, trigger, status, counts, errors, started_at, finished_at
           FROM ${t.syncRuns} WHERE source = $1
          ORDER BY started_at DESC LIMIT $2`,
        [source, limit],
      );
      return rows as {
        id: string;
        trigger: string;
        status: string;
        counts: Record<string, number>;
        errors: Record<string, string | number>;
        started_at: Date;
        finished_at: Date | null;
      }[];
    },

    /** Upserts a batch (keyed source + type + id), tagging the run id. */
    async upsert(
      source: string,
      runId: number | null,
      items: {
        resource: FhirResource;
        text?: string | null;
        effectiveAt?: string | null;
      }[],
    ): Promise<number> {
      const rows = items
        .filter((i) => i.resource.id)
        .map((i) => ({
          t: i.resource.resourceType,
          i: i.resource.id,
          r: i.resource,
          x: i.text ?? null,
          lu: i.resource.meta?.lastUpdated ?? null,
          ea: i.effectiveAt ?? null,
        }));
      if (rows.length === 0) return 0;
      await pool.query(
        `INSERT INTO ${t.resources}
           (source, resource_type, resource_id, resource, text, last_updated,
            effective_at, sync_run_id, fetched_at)
         SELECT $1, e->>'t', e->>'i', e->'r', e->>'x',
                (e->>'lu')::timestamptz, (e->>'ea')::timestamptz, $2, now()
           FROM jsonb_array_elements($3::jsonb) AS e
         ON CONFLICT (source, resource_type, resource_id) DO UPDATE
           SET resource = EXCLUDED.resource,
               text = COALESCE(EXCLUDED.text, ${t.resources}.text),
               last_updated = EXCLUDED.last_updated,
               effective_at = EXCLUDED.effective_at,
               sync_run_id = EXCLUDED.sync_run_id,
               fetched_at = now()`,
        [source, runId, JSON.stringify(rows)],
      );
      return rows.length;
    },

    /** After a full sync of `types`, drops rows that run didn't see. */
    async pruneStale(
      source: string,
      runId: number,
      types: string[],
    ): Promise<number> {
      const res = await pool.query(
        `DELETE FROM ${t.resources}
          WHERE source = $1 AND resource_type = ANY($3::text[])
            AND (sync_run_id IS NULL OR sync_run_id <> $2)`,
        [source, runId, types],
      );
      return res.rowCount ?? 0;
    },

    /** Newest first by effective date. `source` null = every source. */
    async list(
      type: string | string[],
      opts: {
        source?: string | null;
        since?: string | Date | null;
        limit?: number;
      } = {},
    ): Promise<CachedResource[]> {
      const { rows } = await pool.query(
        `SELECT source, resource, text, effective_at, last_updated
           FROM ${t.resources}
          WHERE resource_type = ANY($1::text[])
            AND ($2::text IS NULL OR source = $2)
            AND ($3::timestamptz IS NULL OR effective_at >= $3)
          ORDER BY effective_at DESC NULLS LAST, resource_id
          LIMIT $4`,
        [
          Array.isArray(type) ? type : [type],
          opts.source ?? null,
          opts.since ?? null,
          opts.limit ?? 500,
        ],
      );
      return rows.map(toCached);
    },

    async get(
      type: string,
      id: string,
      source?: string | null,
    ): Promise<CachedResource | null> {
      const { rows } = await pool.query(
        `SELECT source, resource, text, effective_at, last_updated
           FROM ${t.resources}
          WHERE resource_type = $1 AND resource_id = $2
            AND ($3::text IS NULL OR source = $3)
          LIMIT 1`,
        [type, id, source ?? null],
      );
      return rows[0] ? toCached(rows[0]) : null;
    },

    /** Case-insensitive substring search over resource JSON and note text. */
    async search(
      query: string,
      opts: { source?: string | null; types?: string[]; limit?: number } = {},
    ): Promise<CachedResource[]> {
      const like = `%${query.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      const { rows } = await pool.query(
        `SELECT source, resource, text, effective_at, last_updated
           FROM ${t.resources}
          WHERE (resource::text ILIKE $1 OR text ILIKE $1)
            AND ($2::text IS NULL OR source = $2)
            AND ($3::text[] IS NULL OR resource_type = ANY($3::text[]))
          ORDER BY effective_at DESC NULLS LAST
          LIMIT $4`,
        [like, opts.source ?? null, opts.types ?? null, opts.limit ?? 50],
      );
      return rows.map(toCached);
    },

    async counts(source?: string | null): Promise<Record<string, number>> {
      const { rows } = await pool.query(
        `SELECT resource_type, count(*)::int AS n FROM ${t.resources}
          WHERE ($1::text IS NULL OR source = $1)
          GROUP BY resource_type ORDER BY resource_type`,
        [source ?? null],
      );
      return Object.fromEntries(rows.map((r) => [r.resource_type, r.n]));
    },
  };
}

function toCached(r: Record<string, unknown>): CachedResource {
  return {
    source: r.source as string,
    resource: r.resource as FhirResource,
    text: (r.text as string | null) ?? null,
    effectiveAt: (r.effective_at as Date | null) ?? null,
    lastUpdated: (r.last_updated as Date | null) ?? null,
  };
}

export type ResourceCache = ReturnType<typeof createResourceCache>;
