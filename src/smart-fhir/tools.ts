import { z } from "zod";

import { hasText } from "../text.js";
// Shared read-only MCP tool catalog for health-records servers
// across providers. Every server exposes the
// same op names and output shape so an agent can fan one question out to all
// of them. Ops read only the local cache (fhir_resources); `sync_now` is the
// one op that asks the worker to call the provider. No MCP SDK
// dependency: servers register `inputSchema` (JSON Schema) with their own
// MCP server and call `runHealthRecordOperation`.
import {
  codeLabel,
  codeText,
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
} from "./format.js";
import type { CachedResource } from "./resource-cache.js";
import { codeableConceptSchema, field } from "./schemas.js";
import {
  ACTIVE_MED,
  cite,
  clinicalStatus,
  dateOf,
  describeConnection,
  emptyHint,
  fence,
  type HealthRecordOperation,
  type HealthRecordToolContext,
  int,
  isLab,
  isVital,
  listType,
  matchesCode,
  P,
  requiredStr,
  schema,
  scope,
  str,
  validateHealthRecordArgs,
} from "./tool-support.js";

const participantSchema = z.array(
  z.object({
    individual: z.object({ display: z.string().optional() }).optional(),
  }),
);
const locationSchema = z.array(
  z.object({
    location: z.object({ display: z.string().optional() }).optional(),
  }),
);

export {
  attentionReason,
  connectionAlerts,
  type HealthRecordOperation,
  type HealthRecordToolContext,
  validateHealthRecordArgs,
} from "./tool-support.js";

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
      const conns = hasText(s.source)
        ? s.connections.filter((c) => c.id === s.source)
        : s.connections;
      if (conns.length === 0) return emptyHint(ctx, s);
      const out: string[] = [];
      for (const c of conns) {
        const counts = await ctx.cache.counts(c.id);
        const runs = await ctx.cache.lastRuns(c.id, 3);
        out.push(describeConnection(c, counts, runs));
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
        (g) => ACTIVE_MED.has(g.status),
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
      for (const o of obs.filter((x) => isVital(x.resource))) {
        const code = field(o.resource, "code", codeableConceptSchema);
        const key = codeLabel(code) || codeText(code);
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
        : groups.filter((g) => ACTIVE_MED.has(g.status));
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
      if (!hasText(loinc) && !hasText(name))
        throw new Error('Pass "loinc" or "name"');
      const { s, rows } = await listType(ctx, args, "Observation", 20000);
      const hits = rows
        .filter((r) => matchesCode(r.resource, name, loinc))
        .toReversed();
      const series = hits.map((r) =>
        cite(
          s,
          r,
          `${dateOf(r.resource)}  ${observationValue(r.resource)}  — ${ref(r.resource)}`,
        ),
      );
      const first = hits[0];
      const label = first
        ? codeText(field(first.resource, "code", codeableConceptSchema))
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
          const e = r.resource;
          const who = (field(e, "participant", participantSchema) ?? [])
            .map((p) => p.individual?.display)
            .filter(Boolean)
            .join(", ");
          const where = (field(e, "location", locationSchema) ?? [])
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
            `${formatResource(r.resource)}${hasText(r.text) ? ` [text ${r.text.length} chars]` : " [no text]"}`,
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
      const raw = requiredStr(args, "id");
      const [first, second] = raw.split("/", 2);
      const [type, id] =
        second === undefined ? [null, raw] : [first ?? null, second];
      const types =
        type === null || type === ""
          ? ["DocumentReference", "DiagnosticReport"]
          : [type];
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
      const rows = await ctx.cache.search(requiredStr(args, "query"), {
        source: s.source,
        ...(types !== undefined && types.length > 0 ? { types } : {}),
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
    if (!op.readOnly) {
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
      text: `${name} failed: ${error instanceof Error ? error.message.slice(0, 300) : "error"}`,
    };
  }
}
