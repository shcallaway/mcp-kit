// Shared read-only MCP tool catalog for health-records servers
// across providers. Every server exposes the
// same op names and output shape so an agent can fan one question out to all
// of them. Ops read only the local cache (fhir_resources); `sync_now` is the
// one op that asks the worker to call the provider. No MCP SDK or zod
// dependency: servers register `inputSchema` (JSON Schema) with their own
// MCP server and call `runHealthRecordOperation`.
import { fenceUntrusted } from "../security.js";
import {
  codeLabel,
  codeText,
  fhirDate,
  formatAllergy,
  formatCondition,
  formatImmunization,
  formatLab,
  formatMedicationGroup,
  formatPatient,
  formatResource,
  groupMedications,
  observationValue,
  ref,
  resourceDate,
  SYSTEMS,
} from "./format.js";
import type { CachedResource, ConnectionInfo, ResourceCache } from "./store.js";
import type { CodeableConcept, FhirResource } from "./types.js";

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

type JsonSchema = {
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

type Args = Record<string, unknown>;

// ---------------------------------------------------------------------------
// argument helpers
// ---------------------------------------------------------------------------

const P = {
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

function schema(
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

/** Validates args against an op's (flat) schema; throws a short message. */
export function validateHealthRecordArgs(
  op: HealthRecordOperation,
  raw: unknown,
): Args {
  const args = (raw ?? {}) as Args;
  if (typeof args !== "object" || Array.isArray(args)) {
    throw new TypeError("arguments must be an object");
  }
  const props = op.inputSchema.properties;
  for (const key of Object.keys(args)) {
    if (!(key in props)) throw new Error(`unknown argument "${key}"`);
  }
  for (const key of op.inputSchema.required ?? []) {
    if (args[key] === undefined || args[key] === "") {
      throw new Error(`"${key}" is required`);
    }
  }
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined || value === null) continue;
    const p = props[key]!;
    if (p.type === "string") {
      if (typeof value !== "string")
        throw new TypeError(`"${key}" must be text`);
      if (value.length > 500) throw new Error(`"${key}" is too long`);
      if (Array.isArray(p.enum) && !p.enum.includes(value)) {
        throw new Error(`"${key}" must be one of ${p.enum.join(", ")}`);
      }
      if (key === "since" && !/^\d{4}(-\d{2}(-\d{2})?)?$/.test(value)) {
        throw new Error(`"since" must be YYYY, YYYY-MM or YYYY-MM-DD`);
      }
    } else if (p.type === "integer") {
      if (!Number.isInteger(value))
        throw new TypeError(`"${key}" must be an integer`);
      const n = value as number;
      if (typeof p.minimum === "number" && n < p.minimum)
        throw new Error(`"${key}" must be >= ${p.minimum}`);
      if (typeof p.maximum === "number" && n > p.maximum)
        throw new Error(`"${key}" must be <= ${p.maximum}`);
    }
  }
  return args;
}

const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
const int = (v: unknown, def: number) =>
  typeof v === "number" && Number.isInteger(v) ? v : def;

function sinceDate(v: unknown): string | null {
  const s = str(v);
  if (!s) return null;
  return s.length === 4 ? `${s}-01-01` : s.length === 7 ? `${s}-01` : s;
}

// ---------------------------------------------------------------------------
// connections + source labels
// ---------------------------------------------------------------------------

interface Scope {
  /** Cache source filter (null = all). */
  source: string | null;
  labels: Map<string, string>;
  connections: ConnectionInfo[];
}

function labelOf(c: ConnectionInfo): string {
  return c.label ?? c.id;
}

async function scope(ctx: HealthRecordToolContext, args: Args): Promise<Scope> {
  const connections = await ctx.listConnections();
  const labels = new Map(connections.map((c) => [c.id, labelOf(c)]));
  const want = str(args.connection);
  if (!want) return { source: null, labels, connections };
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

function cite(s: Scope, r: CachedResource, line: string): string {
  // Prefix the connection label only when several connections exist.
  return s.labels.size > 1
    ? `[${s.labels.get(r.source) ?? r.source}] ${line}`
    : line;
}

function fence(ctx: HealthRecordToolContext, header: string, lines: string[]) {
  const body = lines.length ? lines.join("\n") : "(none in the cache)";
  return `${header}\n${fenceUntrusted(body, ctx.fenceLabel ?? "HEALTH_RECORD")}`;
}

function emptyHint(ctx: HealthRecordToolContext, s: Scope): string {
  if (s.connections.length === 0) {
    return `No ${ctx.sourceName} connection yet. The owner connects at ${ctx.connectUrl} (desktop or phone).`;
  }
  return "";
}

function categories(r: FhirResource): string[] {
  const cats =
    (r.category as CodeableConcept[] | CodeableConcept | undefined) ?? [];
  const list = Array.isArray(cats) ? cats : [cats];
  return list.flatMap((c) =>
    (c.coding ?? []).map((x) => (x.code ?? "").toLowerCase()),
  );
}

const isLab = (r: FhirResource) => categories(r).includes("laboratory");
const isVital = (r: FhirResource) => categories(r).includes("vital-signs");

function matchesCode(r: FhirResource, name?: string, loinc?: string): boolean {
  const code = r.code as CodeableConcept | undefined;
  if (loinc) {
    const hit = (code?.coding ?? []).some(
      (c) => c.code === loinc && (!c.system || c.system === SYSTEMS.loinc),
    );
    if (!hit) return false;
  }
  if (name) {
    const hay = [code?.text, ...(code?.coding ?? []).map((c) => c.display)]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    if (!hay.includes(name.toLowerCase())) return false;
  }
  return true;
}

function clinicalStatus(r: FhirResource): string {
  const cs = r.clinicalStatus as CodeableConcept | undefined;
  return (cs?.coding?.[0]?.code ?? cs?.text ?? "").toLowerCase();
}

const ACTIVE_MED = new Set(["active", "on-hold", "intended", "draft"]);

// ---------------------------------------------------------------------------
// operations
// ---------------------------------------------------------------------------

async function listType(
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

function dateOf(r: FhirResource): string {
  return fhirDate(resourceDate(r));
}

const ops: HealthRecordOperation[] = [
  {
    name: "connection_status",
    title: "Connection status",
    description:
      "Connections (one per provider login), their status, last sync, when persistent access ends, cached record counts and recent sync runs. Call first when results look empty or stale.",
    readOnly: true,
    inputSchema: schema({ connection: P.connection }),
    async run(ctx, args) {
      const s = await scope(ctx, args);
      const conns = s.source
        ? s.connections.filter((c) => c.id === s.source)
        : s.connections;
      if (conns.length === 0) return emptyHint(ctx, s);
      const out: string[] = [];
      for (const c of conns) {
        const counts = await ctx.cache.counts(c.id);
        const runs = await ctx.cache.lastRuns(c.id, 3);
        const attention = attentionReason(c);
        const org =
          typeof c.metadata.orgName === "string"
            ? ` — ${c.metadata.orgName}`
            : "";
        out.push(
          [
            `${labelOf(c)}${org} (id ${c.id}): ${c.status}${attention ? ` ⚠ ${attention}` : ""}`,
            `  last sync: ${c.lastSyncAt?.toISOString() ?? "never"}; access token refreshed: ${c.lastRefreshedAt?.toISOString() ?? "never"}`,
            `  persistent access ends: ${c.refreshExpiresAt?.toISOString() ?? "not reported (indefinite or unknown)"}`,
            c.lastError ? `  last error: ${c.lastError}` : "",
            `  cached: ${
              Object.entries(counts)
                .map(([k, v]) => `${k} ${v}`)
                .join(", ") || "nothing yet"
            }`,
            ...runs.map(
              (r) =>
                `  run ${r.id} (${r.trigger}) ${r.status} ${r.started_at.toISOString()}${
                  Object.keys(r.errors ?? {}).length
                    ? ` errors: ${Object.entries(r.errors)
                        .map(([k, v]) => `${k}=${v}`)
                        .join(", ")}`
                    : ""
                }`,
            ),
          ]
            .filter(Boolean)
            .join("\n"),
        );
      }
      out.push(`Reconnect / add a login: ${ctx.connectUrl}`);
      return out.join("\n\n");
    },
  },
  {
    name: "sync_now",
    title: "Sync now",
    description:
      "Ask the worker to re-download records from the provider now (normally nightly). Returns immediately; check connection_status a minute later.",
    readOnly: true,
    inputSchema: schema({ connection: P.connection }),
    async run(ctx, args) {
      const s = await scope(ctx, args);
      if (s.connections.length === 0) return emptyHint(ctx, s);
      const queued = await ctx.requestSync(s.source);
      return queued.length
        ? `Sync queued for: ${queued.map((id) => s.labels.get(id) ?? id).join(", ")}.`
        : "Nothing to sync: no active connection (see connection_status).";
    },
  },
  {
    name: "patient_summary",
    title: "Patient summary",
    description:
      "Demographics plus active problems, active medications, allergies, latest vitals and recent visits, each line citing its date and Type/id.",
    readOnly: true,
    inputSchema: schema({ connection: P.connection }),
    async run(ctx, args) {
      const s = await scope(ctx, args);
      if (s.connections.length === 0) return emptyHint(ctx, s);
      const get = (t: string | string[], limit = 2000) =>
        ctx.cache.list(t, { source: s.source, limit });
      const [patients, conds, meds, allergies, obs, encs] = await Promise.all([
        get("Patient", 10),
        get("Condition"),
        get(["MedicationRequest", "MedicationStatement", "MedicationDispense"]),
        get("AllergyIntolerance"),
        get("Observation", 3000),
        get("Encounter", 5),
      ]);
      const lines: string[] = [];
      lines.push(
        "Patient:",
        ...patients.map((p) => cite(s, p, formatPatient(p.resource))),
      );
      const activeConds = conds.filter((c) =>
        ["active", "recurrence", "relapse", ""].includes(
          clinicalStatus(c.resource),
        ),
      );
      lines.push(
        "",
        `Active problems (${activeConds.length}):`,
        ...activeConds.map((c) => cite(s, c, formatCondition(c.resource))),
      );
      const medGroups = groupMedications(meds.map((m) => m.resource)).filter(
        (g) => ACTIVE_MED.has(g.status ?? ""),
      );
      lines.push(
        "",
        `Active medications (${medGroups.length}):`,
        ...medGroups.map(formatMedicationGroup),
      );
      lines.push(
        "",
        `Allergies (${allergies.length}):`,
        ...allergies.map((a) => cite(s, a, formatAllergy(a.resource))),
      );
      const latestVitals = new Map<string, CachedResource>();
      for (const o of obs.filter((o) => isVital(o.resource))) {
        const key =
          codeLabel(o.resource.code as CodeableConcept) ||
          codeText(o.resource.code as CodeableConcept);
        if (!latestVitals.has(key)) latestVitals.set(key, o);
      }
      lines.push(
        "",
        "Latest vitals:",
        ...[...latestVitals.values()].map((o) =>
          cite(s, o, formatLab(o.resource)),
        ),
      );
      lines.push(
        "",
        "Recent visits:",
        ...encs.map((e) => cite(s, e, formatResource(e.resource))),
      );
      return fence(ctx, `${ctx.sourceName} summary`, lines);
    },
  },
  {
    name: "list_conditions",
    title: "List conditions",
    description: "Problems/diagnoses with status, onset and codes.",
    readOnly: true,
    inputSchema: schema({
      connection: P.connection,
      status: {
        type: "string",
        enum: ["active", "all"],
        description: "active (default) or all, including resolved.",
      },
      since: P.since,
    }),
    async run(ctx, args) {
      const { s, rows } = await listType(ctx, args, "Condition");
      const all = str(args.status) === "all";
      const list = all
        ? rows
        : rows.filter((r) =>
            ["active", "recurrence", "relapse", ""].includes(
              clinicalStatus(r.resource),
            ),
          );
      return fence(
        ctx,
        `${list.length} condition(s)${all ? "" : " (active)"}${emptyHint(ctx, s)}`,
        list.map((r) => cite(s, r, formatCondition(r.resource))),
      );
    },
  },
  {
    name: "list_medications",
    title: "List medications",
    description:
      "Medications merged across prescriptions, statements and pharmacy fills (grouped by RxNorm), with dose, status and last fill.",
    readOnly: true,
    inputSchema: schema({
      connection: P.connection,
      status: {
        type: "string",
        enum: ["active", "all"],
        description: "active (default) or all, including stopped/completed.",
      },
      since: P.since,
    }),
    async run(ctx, args) {
      const { s, rows } = await listType(ctx, args, [
        "MedicationRequest",
        "MedicationStatement",
        "MedicationDispense",
      ]);
      const meds = await ctx.cache.list("Medication", {
        source: s.source,
        limit: 5000,
      });
      const groups = groupMedications([
        ...rows.map((r) => r.resource),
        ...meds.map((m) => m.resource),
      ]);
      const all = str(args.status) === "all";
      const list = all
        ? groups
        : groups.filter((g) => ACTIVE_MED.has(g.status ?? ""));
      return fence(
        ctx,
        `${list.length} medication(s)${all ? "" : " (active)"}${emptyHint(ctx, s)}`,
        list.map(formatMedicationGroup),
      );
    },
  },
  {
    name: "list_allergies",
    title: "List allergies",
    description: "Allergies and intolerances with reactions and criticality.",
    readOnly: true,
    inputSchema: schema({ connection: P.connection }),
    async run(ctx, args) {
      const { s, rows } = await listType(ctx, args, "AllergyIntolerance");
      return fence(
        ctx,
        `${rows.length} allergy record(s)${emptyHint(ctx, s)}`,
        rows.map((r) => cite(s, r, formatAllergy(r.resource))),
      );
    },
  },
  {
    name: "list_immunizations",
    title: "List immunizations",
    description: "Vaccines given, newest first, with CVX codes.",
    readOnly: true,
    inputSchema: schema({ connection: P.connection, since: P.since }),
    async run(ctx, args) {
      const { s, rows } = await listType(ctx, args, "Immunization");
      return fence(
        ctx,
        `${rows.length} immunization(s)${emptyHint(ctx, s)}`,
        rows.map((r) => cite(s, r, formatImmunization(r.resource))),
      );
    },
  },
  {
    name: "list_procedures",
    title: "List procedures",
    description: "Procedures performed, newest first.",
    readOnly: true,
    inputSchema: schema({
      connection: P.connection,
      since: P.since,
      limit: P.limit(100, 500),
    }),
    async run(ctx, args) {
      const { s, rows } = await listType(
        ctx,
        args,
        "Procedure",
        int(args.limit, 100),
      );
      return fence(
        ctx,
        `${rows.length} procedure(s)${emptyHint(ctx, s)}`,
        rows.map((r) => cite(s, r, formatResource(r.resource))),
      );
    },
  },
  {
    name: "search_labs",
    title: "Search lab results",
    description:
      "Lab results (Observation category laboratory) by test name substring and/or LOINC code, newest first, with value, reference range and H/L flag.",
    readOnly: true,
    inputSchema: schema({
      connection: P.connection,
      name: {
        type: "string",
        description: "Test name substring, e.g. 'A1c', 'LDL'.",
      },
      loinc: { type: "string", description: "LOINC code, e.g. 4548-4." },
      since: P.since,
      limit: P.limit(100, 1000),
    }),
    async run(ctx, args) {
      const { s, rows } = await listType(ctx, args, "Observation", 20000);
      const name = str(args.name);
      const loinc = str(args.loinc);
      const hits = rows
        .filter(
          (r) => isLab(r.resource) && matchesCode(r.resource, name, loinc),
        )
        .slice(0, int(args.limit, 100));
      return fence(
        ctx,
        `${hits.length} lab result(s)${emptyHint(ctx, s)}`,
        hits.map((r) => cite(s, r, formatLab(r.resource))),
      );
    },
  },
  {
    name: "lab_trend",
    title: "Lab trend",
    description:
      "One lab's values over time, oldest first (by LOINC code, or by name when no code). Use search_labs to find the code.",
    readOnly: true,
    inputSchema: schema({
      connection: P.connection,
      loinc: {
        type: "string",
        description: "LOINC code, e.g. 2093-3 (cholesterol).",
      },
      name: { type: "string", description: "Test name substring if no LOINC." },
      since: P.since,
    }),
    async run(ctx, args) {
      const loinc = str(args.loinc);
      const name = str(args.name);
      if (!loinc && !name) throw new Error('Pass "loinc" or "name"');
      const { s, rows } = await listType(ctx, args, "Observation", 20000);
      const hits = rows
        .filter((r) => matchesCode(r.resource, name, loinc))
        .reverse();
      const series = hits.map((r) =>
        cite(
          s,
          r,
          `${dateOf(r.resource)}  ${observationValue(r.resource)}  — ${ref(r.resource)}`,
        ),
      );
      const label = hits[0]
        ? codeText(hits[0].resource.code as CodeableConcept)
        : (loinc ?? name);
      return fence(
        ctx,
        `${label}: ${hits.length} value(s), oldest first${emptyHint(ctx, s)}`,
        series,
      );
    },
  },
  {
    name: "list_vitals",
    title: "List vitals",
    description:
      "Vital signs (blood pressure, weight, BMI, heart rate, …), newest first; optionally filter by name.",
    readOnly: true,
    inputSchema: schema({
      connection: P.connection,
      name: {
        type: "string",
        description: "Vital name substring, e.g. 'weight'.",
      },
      since: P.since,
      limit: P.limit(100, 1000),
    }),
    async run(ctx, args) {
      const { s, rows } = await listType(ctx, args, "Observation", 20000);
      const name = str(args.name);
      const hits = rows
        .filter((r) => isVital(r.resource) && matchesCode(r.resource, name))
        .slice(0, int(args.limit, 100));
      return fence(
        ctx,
        `${hits.length} vital sign(s)${emptyHint(ctx, s)}`,
        hits.map((r) => cite(s, r, formatLab(r.resource))),
      );
    },
  },
  {
    name: "list_encounters",
    title: "List encounters",
    description: "Visits (office, telehealth, hospital), newest first.",
    readOnly: true,
    inputSchema: schema({
      connection: P.connection,
      since: P.since,
      limit: P.limit(50, 500),
    }),
    async run(ctx, args) {
      const { s, rows } = await listType(
        ctx,
        args,
        "Encounter",
        int(args.limit, 50),
      );
      return fence(
        ctx,
        `${rows.length} encounter(s)${emptyHint(ctx, s)}`,
        rows.map((r) => {
          const e = r.resource as FhirResource & Record<string, unknown>;
          const who = (
            (e.participant as
              | { individual?: { display?: string } }[]
              | undefined) ?? []
          )
            .map((p) => p.individual?.display)
            .filter(Boolean)
            .join(", ");
          const where = (
            (e.location as { location?: { display?: string } }[] | undefined) ??
            []
          )
            .map((l) => l.location?.display)
            .filter(Boolean)
            .join(", ");
          const extra = [who, where].filter(Boolean).join(" @ ");
          return cite(
            s,
            r,
            `${formatResource(e)}${extra ? ` (${extra})` : ""}`,
          );
        }),
      );
    },
  },
  {
    name: "list_documents",
    title: "List documents",
    description:
      "Clinical notes and reports (DocumentReference, DiagnosticReport), newest first, marking which have readable text. Read one with get_document.",
    readOnly: true,
    inputSchema: schema({
      connection: P.connection,
      since: P.since,
      limit: P.limit(50, 500),
    }),
    async run(ctx, args) {
      const { s, rows } = await listType(
        ctx,
        args,
        ["DocumentReference", "DiagnosticReport"],
        int(args.limit, 50),
      );
      return fence(
        ctx,
        `${rows.length} document(s)${emptyHint(ctx, s)}`,
        rows.map((r) =>
          cite(
            s,
            r,
            `${formatResource(r.resource)}${r.text ? ` [text ${r.text.length} chars]` : " [no text]"}`,
          ),
        ),
      );
    },
  },
  {
    name: "get_document",
    title: "Get document",
    description:
      "Full text of one clinical note or report (id from list_documents), paged by offset.",
    readOnly: true,
    inputSchema: schema(
      {
        id: {
          type: "string",
          description:
            "DocumentReference/<id>, DiagnosticReport/<id>, or a bare id.",
        },
        connection: P.connection,
        offset: {
          type: "integer",
          minimum: 0,
          maximum: 10_000_000,
          description: "Character offset (default 0).",
        },
        max_chars: {
          type: "integer",
          minimum: 500,
          maximum: 50_000,
          description: "Default 20000.",
        },
      },
      ["id"],
    ),
    async run(ctx, args) {
      const s = await scope(ctx, args);
      const raw = str(args.id)!;
      const [type, id] = raw.includes("/")
        ? (raw.split("/", 2) as [string, string])
        : [null, raw];
      const types = type ? [type] : ["DocumentReference", "DiagnosticReport"];
      let hit: CachedResource | null = null;
      for (const t of types) {
        hit = await ctx.cache.get(t, id, s.source);
        if (hit) break;
      }
      if (!hit) throw new Error(`No cached document ${raw}`);
      const offset = int(args.offset, 0);
      const max = int(args.max_chars, 20_000);
      const text = hit.text ?? "";
      const page = text.slice(offset, offset + max);
      const more = offset + max < text.length;
      return fence(
        ctx,
        `${cite(s, hit, formatResource(hit.resource))}\n${
          text
            ? `chars ${offset}–${offset + page.length} of ${text.length}${more ? ` (more: offset ${offset + max})` : ""}`
            : "No readable text (PDF/image or none attached)."
        }`,
        page ? [page] : [],
      );
    },
  },
  {
    name: "search_records",
    title: "Search records",
    description:
      "Case-insensitive full-text search across every cached record and note text. Returns one line per match.",
    readOnly: true,
    inputSchema: schema(
      {
        query: {
          type: "string",
          description: "Words to find, e.g. 'metformin' or 'MRI'.",
        },
        connection: P.connection,
        types: {
          type: "string",
          description:
            "Comma-separated resource types to limit to, e.g. 'Condition,Observation'.",
        },
        limit: P.limit(50, 200),
      },
      ["query"],
    ),
    async run(ctx, args) {
      const s = await scope(ctx, args);
      const types = str(args.types)
        ?.split(",")
        .map((t) => t.trim())
        .filter((t) => /^[A-Za-z]+$/.test(t));
      const rows = await ctx.cache.search(str(args.query)!, {
        source: s.source,
        types: types?.length ? types : undefined,
        limit: int(args.limit, 50),
      });
      return fence(
        ctx,
        `${rows.length} match(es)${emptyHint(ctx, s)}`,
        rows.map((r) => cite(s, r, formatResource(r.resource))),
      );
    },
  },
];

/** Throws unless every op is read-only and names are unique. */
export function assertReadOnlyCatalog(
  list: readonly { name: string; readOnly: boolean }[],
): void {
  const seen = new Set<string>();
  for (const op of list) {
    if (op.readOnly !== true) {
      throw new Error(`Operation ${op.name} is not readOnly; refusing to load`);
    }
    if (seen.has(op.name)) throw new Error(`Duplicate operation ${op.name}`);
    seen.add(op.name);
  }
}

assertReadOnlyCatalog(ops);

/** The shared catalog (frozen; every op readOnly). */
export const HEALTH_RECORD_OPERATIONS: readonly HealthRecordOperation[] =
  Object.freeze(ops);

/**
 * Validates and runs one op. Returns `{ ok, text }`; errors carry only the
 * message (never FHIR payloads).
 */
export async function runHealthRecordOperation(
  ctx: HealthRecordToolContext,
  name: string,
  rawArgs: unknown,
): Promise<{ ok: boolean; text: string }> {
  const op = HEALTH_RECORD_OPERATIONS.find((o) => o.name === name);
  if (!op) return { ok: false, text: `Unknown operation ${name}` };
  try {
    const args = validateHealthRecordArgs(op, rawArgs);
    return { ok: true, text: await op.run(ctx, args) };
  } catch (error) {
    return {
      ok: false,
      text: `${name} failed: ${(error as Error).message?.slice(0, 300) ?? "error"}`,
    };
  }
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
    return `failing${c.lastError ? `: ${c.lastError}` : ""}`;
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
    return why
      ? [
          `${options.sourceName} · ${labelOf(c)}: ${why}. Reconnect: ${options.connectUrl}`,
        ]
      : [];
  });
}
