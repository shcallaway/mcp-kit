// Postgres persistence for SMART on FHIR records: the fhir_resources jsonb
// cache and the sync_runs log.
// pg is an optional peer dependency; only its types are imported here.
import { z } from "zod";

import { hasText } from "../text.js";
import {
  nullableDate,
  nullableString,
  queryRows,
} from "./rows.js";
import { fhirResourceSchema } from "./schemas.js";
import {
  type Queryable,
  type SmartTableNames,
  smartTableNames,
} from "./store.js";
import type { FhirResource } from "./types.js";

export interface CachedResource {
  source: string;
  resource: FhirResource;
  text: string | null;
  effectiveAt: Date | null;
  lastUpdated: Date | null;
}

const idSchema = z.union([z.string(), z.number()]).transform(String);

const syncRunRowSchema = z.object({
  id: idSchema,
  trigger: z.string(),
  status: z.string(),
  counts: z
    .record(z.string(), z.number())
    .nullish()
    .transform((v) => v ?? {}),
  errors: z
    .record(z.string(), z.union([z.string(), z.number()]))
    .nullish()
    .transform((v) => v ?? {}),
  started_at: z.date(),
  finished_at: nullableDate,
});

const cachedRowSchema = z
  .object({
    source: z.string(),
    resource: fhirResourceSchema,
    text: nullableString,
    effective_at: nullableDate,
    last_updated: nullableDate,
  })
  .transform(
    (r): CachedResource => ({
      source: r.source,
      resource: r.resource,
      text: r.text,
      effectiveAt: r.effective_at,
      lastUpdated: r.last_updated,
    }),
  );

/** Sync run bookkeeping (sync_runs). */
function syncRuns(pool: Queryable, t: SmartTableNames) {
  return {
    async startRun(source: string, trigger = "scheduled"): Promise<number> {
      const [row] = await queryRows(
        pool,
        z.object({ id: idSchema }),
        `INSERT INTO ${t.syncRuns} (source, trigger) VALUES ($1, $2) RETURNING id`,
        [source, trigger],
      );
      if (row === undefined) throw new Error("sync run insert returned no id");
      return Number(row.id);
    },

    async finishRun(
      runId: number,
      result: {
        status: "ok" | "partial" | "error";
        counts: Record<string, number>;
        errors: Record<string, string | number>;
      },
    ): Promise<void> {
      const [row] = await queryRows(
        pool,
        z.object({ source: z.string() }),
        `UPDATE ${t.syncRuns} SET status = $2, counts = $3, errors = $4,
            finished_at = now() WHERE id = $1 RETURNING source`,
        [
          runId,
          result.status,
          JSON.stringify(result.counts),
          JSON.stringify(result.errors),
        ],
      );
      if (row !== undefined && result.status !== "error") {
        await pool.query(
          `UPDATE ${t.connections} SET last_sync_at = now(), updated_at = now()
            WHERE id = $1`,
          [row.source],
        );
      }
    },

    async lastRuns(source: string, limit = 5) {
      return queryRows(
        pool,
        syncRunRowSchema,
        `SELECT id, trigger, status, counts, errors, started_at, finished_at
           FROM ${t.syncRuns} WHERE source = $1
          ORDER BY started_at DESC LIMIT $2`,
        [source, limit],
      );

    },
  };
}

/** Writes to the fhir_resources cache: batch upserts and pruning. */
function resourceWrites(pool: Queryable, t: SmartTableNames) {
  return {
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
        .filter((i) => hasText(i.resource.id))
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
  };
}

/** Reads from the fhir_resources cache. */
function resourceReads(pool: Queryable, t: SmartTableNames) {
  return {
    /** Newest first by effective date. `source` null = every source. */
    async list(
      type: string | string[],
      opts: {
        source?: string | null;
        since?: string | Date | null;
        limit?: number;
      } = {},
    ): Promise<CachedResource[]> {
      return queryRows(
        pool,
        cachedRowSchema,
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
    },

    async get(
      type: string,
      id: string,
      source?: string | null,
    ): Promise<CachedResource | null> {
      const [row] = await queryRows(
        pool,
        cachedRowSchema,
        `SELECT source, resource, text, effective_at, last_updated
           FROM ${t.resources}
          WHERE resource_type = $1 AND resource_id = $2
            AND ($3::text IS NULL OR source = $3)
          LIMIT 1`,
        [type, id, source ?? null],
      );
      return row ?? null;
    },

    /** Case-insensitive substring search over resource JSON and note text. */
    async search(
      query: string,
      opts: { source?: string | null; types?: string[]; limit?: number } = {},
    ): Promise<CachedResource[]> {
      const like = `%${query.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      return queryRows(
        pool,
        cachedRowSchema,
        `SELECT source, resource, text, effective_at, last_updated
           FROM ${t.resources}
          WHERE (resource::text ILIKE $1 OR text ILIKE $1)
            AND ($2::text IS NULL OR source = $2)
            AND ($3::text[] IS NULL OR resource_type = ANY($3::text[]))
          ORDER BY effective_at DESC NULLS LAST
          LIMIT $4`,
        [like, opts.source ?? null, opts.types ?? null, opts.limit ?? 50],
      );
    },

    async counts(source?: string | null): Promise<Record<string, number>> {
      const rows = await queryRows(
        pool,
        z.object({ resource_type: z.string(), n: z.number() }),
        `SELECT resource_type, count(*)::int AS n FROM ${t.resources}
          WHERE ($1::text IS NULL OR source = $1)
          GROUP BY resource_type ORDER BY resource_type`,
        [source ?? null],
      );
      return Object.fromEntries(rows.map((r) => [r.resource_type, r.n]));
    },
  };
}

export function createResourceCache(pool: Queryable, prefix = "") {
  const t = smartTableNames(prefix);
  return {
    ...syncRuns(pool, t),
    ...resourceWrites(pool, t),
    ...resourceReads(pool, t),
  };
}

export type ResourceCache = ReturnType<typeof createResourceCache>;
