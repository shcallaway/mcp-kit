// Argument validation, scoping and formatting helpers shared by the health
// record tool catalog (tools.ts) and its alert helpers.
import { fenceUntrusted } from "../security.js";
import { hasText } from "../text.js";
import { fhirDate, resourceDate, SYSTEMS } from "./format.js";
import type { CachedResource, ResourceCache } from "./resource-cache.js";
import {
  codeableConceptList,
  codeableConceptSchema,
  field,
} from "./schemas.js";
import type { ConnectionInfo } from "./token-store.js";
import type { FhirResource } from "./types.js";

/** What a server hands the catalog. Nothing here may expose tokens. */
export interface HealthRecordToolContext {
  cache: ResourceCache;
  /** Token-free connection rows (TokenStore.list). */
  listConnections(): Promise<ConnectionInfo[]>;
  /**
   * Ask the worker to sync now (e.g. NOTIFY). `connectionId` null = all
   * active connections. Returns the connection ids queued.
   */
  requestSync(connectionId: string | null): Promise<string[]>;
  /** Human name of this source, e.g. "Example Health". */
  sourceName: string;
  /** Where the owner (re)connects, e.g. https://mcp.example.com/connect. */
  connectUrl: string;
  /** Untrusted-content fence label (default "HEALTH_RECORD"). */
  fenceLabel?: string;
}

export type JsonSchema = {
  type: "object";
  properties: Record<string, Record<string, unknown>>;
  required?: string[];
  additionalProperties: false;
};

export interface HealthRecordOperation {
  name: string;
  title: string;
  description: string;
  /** Always true: the catalog refuses to load otherwise. */
  readOnly: true;
  inputSchema: JsonSchema;
  run(ctx: HealthRecordToolContext, args: Args): Promise<string>;
}

export type Args = Record<string, unknown>;

// ---------------------------------------------------------------------------
// argument helpers
// ---------------------------------------------------------------------------

export const P = {
  connection: {
    type: "string",
    description:
      "Limit to one connection (its label or id, see connection_status). Default: every connection.",
  },
  since: {
    type: "string",
    description: "Only records on/after this date (YYYY-MM-DD).",
  },
  limit: (def: number, max: number) => ({
    type: "integer",
    minimum: 1,
    maximum: max,
    description: `Max results (default ${def}).`,
  }),
} as const;

export function schema(
  properties: JsonSchema["properties"],
  required: string[] = [],
): JsonSchema {
  return {
    type: "object",
    properties,
    ...(required.length ? { required } : {}),
    additionalProperties: false,
  };
}

type PropSchema = Record<string, unknown>;

function checkString(key: string, p: PropSchema, value: unknown): void {
  if (typeof value !== "string") throw new TypeError(`"${key}" must be text`);
  if (value.length > 500) throw new Error(`"${key}" is too long`);
  if (Array.isArray(p.enum) && !p.enum.includes(value)) {
    throw new Error(`"${key}" must be one of ${p.enum.join(", ")}`);
  }
  if (key === "since" && !/^\d{4}(-\d{2}(-\d{2})?)?$/.test(value)) {
    throw new Error(`"since" must be YYYY, YYYY-MM or YYYY-MM-DD`);
  }
}

function checkInteger(key: string, p: PropSchema, value: unknown): void {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new TypeError(`"${key}" must be an integer`);
  }
  if (typeof p.minimum === "number" && value < p.minimum)
    throw new Error(`"${key}" must be >= ${p.minimum}`);
  if (typeof p.maximum === "number" && value > p.maximum)
    throw new Error(`"${key}" must be <= ${p.maximum}`);
}

function checkKeys(op: HealthRecordOperation, record: Args): void {
  for (const key of Object.keys(record)) {
    if (!(key in op.inputSchema.properties))
      throw new Error(`unknown argument "${key}"`);
  }
  for (const key of op.inputSchema.required ?? []) {
    if (record[key] === undefined || record[key] === "") {
      throw new Error(`"${key}" is required`);
    }
  }
}

/** Validates args against an op's (flat) schema; throws a short message. */
export function validateHealthRecordArgs(
  op: HealthRecordOperation,
  raw: unknown,
): Args {
  const args = raw ?? {};
  if (typeof args !== "object" || Array.isArray(args)) {
    throw new TypeError("arguments must be an object");
  }
  const record: Args = { ...args };
  const props = op.inputSchema.properties;
  checkKeys(op, record);
  for (const [key, value] of Object.entries(record)) {
    if (value === undefined || value === null) continue;
    const p = props[key];
    if (p?.type === "string") checkString(key, p, value);
    else if (p?.type === "integer") checkInteger(key, p, value);
  }
  return record;
}

export const str = (v: unknown) =>
  typeof v === "string" && v !== "" ? v : undefined;

/** A required text argument; validation already rejects a missing one, this narrows the type. */
export function requiredStr(args: Args, key: string): string {
  const value = str(args[key]);
  if (value === undefined) throw new Error(`"${key}" is required`);
  return value;
}
export const int = (v: unknown, def: number) =>
  typeof v === "number" && Number.isInteger(v) ? v : def;

function sinceDate(v: unknown): string | null {
  const s = str(v);
  if (s === undefined) return null;
  if (s.length === 4) return `${s}-01-01`;
  if (s.length === 7) return `${s}-01`;
  return s;
}

// ---------------------------------------------------------------------------
// connections + source labels
// ---------------------------------------------------------------------------

export interface Scope {
  /** Cache source filter (null = all). */
  source: string | null;
  labels: Map<string, string>;
  connections: ConnectionInfo[];
}

function labelOf(c: ConnectionInfo): string {
  return c.label ?? c.id;
}

export async function scope(
  ctx: HealthRecordToolContext,
  args: Args,
): Promise<Scope> {
  const connections = await ctx.listConnections();
  const labels = new Map(connections.map((c) => [c.id, labelOf(c)]));
  const want = str(args.connection);
  if (!hasText(want)) return { source: null, labels, connections };
  const hit = connections.find(
    (c) =>
      c.id === want || (c.label ?? "").toLowerCase() === want.toLowerCase(),
  );
  if (!hit) {
    throw new Error(
      `No connection "${want}". Known: ${connections.map(labelOf).join(", ") || "none"}`,
    );
  }
  return { source: hit.id, labels, connections };
}

export function cite(s: Scope, r: CachedResource, line: string): string {
  // Prefix the connection label only when several connections exist.
  return s.labels.size > 1
    ? `[${s.labels.get(r.source) ?? r.source}] ${line}`
    : line;
}

export function fence(
  ctx: HealthRecordToolContext,
  header: string,
  lines: string[],
) {
  const body = lines.length ? lines.join("\n") : "(none in the cache)";
  return `${header}\n${fenceUntrusted(body, ctx.fenceLabel ?? "HEALTH_RECORD")}`;
}

export function emptyHint(ctx: HealthRecordToolContext, s: Scope): string {
  if (s.connections.length === 0) {
    return `No ${ctx.sourceName} connection yet. The owner connects at ${ctx.connectUrl} (desktop or phone).`;
  }
  return "";
}

function categories(r: FhirResource): string[] {
  const cats =
    field(r, "category", codeableConceptList) ??
    field(
      r,
      "category",
      codeableConceptSchema.transform((c) => [c]),
    ) ??
    [];
  return cats.flatMap((c) =>
    (c.coding ?? []).map((x) => (x.code ?? "").toLowerCase()),
  );
}

export const isLab = (r: FhirResource) => categories(r).includes("laboratory");
export const isVital = (r: FhirResource) =>
  categories(r).includes("vital-signs");

export function matchesCode(
  r: FhirResource,
  name?: string,
  loinc?: string,
): boolean {
  const code = field(r, "code", codeableConceptSchema);
  if (hasText(loinc)) {
    const hit = (code?.coding ?? []).some(
      (c) =>
        c.code === loinc && (!hasText(c.system) || c.system === SYSTEMS.loinc),
    );
    if (!hit) return false;
  }
  if (hasText(name)) {
    const hay = [code?.text, ...(code?.coding ?? []).map((c) => c.display)]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    if (!hay.includes(name.toLowerCase())) return false;
  }
  return true;
}

export function clinicalStatus(r: FhirResource): string {
  const cs = field(r, "clinicalStatus", codeableConceptSchema);
  return (cs?.coding?.[0]?.code ?? cs?.text ?? "").toLowerCase();
}

export const ACTIVE_MED = new Set(["active", "on-hold", "intended", "draft"]);

// ---------------------------------------------------------------------------
// operations
// ---------------------------------------------------------------------------

export async function listType(
  ctx: HealthRecordToolContext,
  args: Args,
  types: string | string[],
  limit = 2000,
) {
  const s = await scope(ctx, args);
  const rows = await ctx.cache.list(types, {
    source: s.source,
    since: sinceDate(args.since),
    limit,
  });
  return { s, rows };
}

export function dateOf(r: FhirResource): string {
  return fhirDate(resourceDate(r));
}

// ---------------------------------------------------------------------------
// alerts
// ---------------------------------------------------------------------------

/** Why a connection needs the owner (null = fine). No PHI. */
export function attentionReason(
  c: ConnectionInfo,
  withinMs = 7 * 86_400_000,
  now = Date.now(),
): string | null {
  if (c.status === "needs_reconnect")
    return "needs reconnect (login expired or revoked)";
  if (c.status === "error")
    return `failing${hasText(c.lastError) ? `: ${c.lastError}` : ""}`;
  if (c.status === "pending") return "never finished connecting";
  if (c.status === "revoked") return null;
  if (c.refreshExpiresAt && c.refreshExpiresAt.getTime() < now + withinMs) {
    const days = Math.max(
      0,
      Math.round((c.refreshExpiresAt.getTime() - now) / 86_400_000),
    );
    return `access ends ${c.refreshExpiresAt.toISOString().slice(0, 10)} (${days}d)`;
  }
  if (c.lastSyncAt && c.lastSyncAt.getTime() < now - 3 * 86_400_000) {
    return `no successful sync since ${c.lastSyncAt.toISOString().slice(0, 10)}`;
  }
  return null;
}

/**
 * One line per connection needing attention, for an alert channel. Contains
 * labels, dates and the reconnect link only (no PHI).
 */
export function connectionAlerts(
  connections: ConnectionInfo[],
  options: {
    sourceName: string;
    connectUrl: string;
    withinMs?: number;
    now?: number;
  },
): string[] {
  return connections.flatMap((c) => {
    const why = attentionReason(c, options.withinMs, options.now);
    return hasText(why)
      ? [
          `${options.sourceName} · ${labelOf(c)}: ${why}. Reconnect: ${options.connectUrl}`,
        ]
      : [];
  });
}

/** The connection_status block for one connection (no PHI). */
export function describeConnection(
  c: ConnectionInfo,
  counts: Record<string, number>,
  runs: Awaited<ReturnType<ResourceCache["lastRuns"]>>,
): string {
  const attention = attentionReason(c);
  const org =
    typeof c.metadata.orgName === "string" ? ` — ${c.metadata.orgName}` : "";
  return [
    `${labelOf(c)}${org} (id ${c.id}): ${c.status}${hasText(attention) ? ` ⚠ ${attention}` : ""}`,
    `  last sync: ${c.lastSyncAt?.toISOString() ?? "never"}; access token refreshed: ${c.lastRefreshedAt?.toISOString() ?? "never"}`,
    `  persistent access ends: ${c.refreshExpiresAt?.toISOString() ?? "not reported (indefinite or unknown)"}`,
    hasText(c.lastError) ? `  last error: ${c.lastError}` : "",
    `  cached: ${
      Object.entries(counts)
        .map(([k, v]) => `${k} ${v}`)
        .join(", ") || "nothing yet"
    }`,
    ...runs.map(
      (r) =>
        `  run ${r.id} (${r.trigger}) ${r.status} ${r.started_at.toISOString()}${
          Object.keys(r.errors).length
            ? ` errors: ${Object.entries(r.errors)
                .map(([k, v]) => `${k}=${v}`)
                .join(", ")}`
            : ""
        }`,
    ),
  ]
    .filter(Boolean)
    .join("\n");
}
