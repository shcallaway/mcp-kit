import { hasText } from "../text.js";
import { extractDocumentText } from "./documents.js";
import type { FhirClient } from "./fhir.js";
import { resourceDate } from "./format.js";
import { SmartHttpError } from "./http.js";
import { defaultLogger, type SmartLogger } from "./log.js";
import type { ResourceCache } from "./resource-cache.js";
import { field, referenceSchema } from "./schemas.js";
import type { FhirResource } from "./types.js";

export interface SyncSearch {
  type: string;
  /** Extra search params (e.g. Observation category). */
  params?: Record<string, string>;
  /** Patient search param name (default "patient"). */
  patientParam?: string;
}

/**
 * USCDI patient-compartment searches that every (g)(10)-certified server
 * supports. Observation is split by category because Epic and others
 * require one.
 */
export const USCDI_SEARCHES: SyncSearch[] = [
  { type: "AllergyIntolerance" },
  { type: "Condition" },
  { type: "Procedure" },
  { type: "Immunization" },
  { type: "MedicationRequest" },
  { type: "MedicationStatement" },
  { type: "MedicationDispense" },
  { type: "Observation", params: { category: "laboratory" } },
  { type: "Observation", params: { category: "vital-signs" } },
  { type: "Observation", params: { category: "social-history" } },
  { type: "DiagnosticReport" },
  { type: "DocumentReference" },
  { type: "Encounter" },
  { type: "CarePlan" },
  { type: "CareTeam" },
  { type: "Goal" },
  { type: "Coverage" },
];

export interface SyncResult {
  runId: number | null;
  status: "ok" | "partial" | "error";
  /** Resources fetched per type. */
  counts: Record<string, number>;
  /** Failed searches: key → HTTP status (or "exception"). */
  errors: Record<string, string | number>;
  /**
   * Searches/reads the server refused as unsupported or out of scope
   * (400/403/404/405/410/422/501): key → status. Not an error.
   */
  skipped: Record<string, number>;
  documentsExtracted: number;
  pruned: number;
}

function searchKey(s: SyncSearch): string {
  const p = Object.entries(s.params ?? {})
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  return p ? `${s.type}?${p}` : s.type;
}

const SKIPPABLE = new Set([400, 403, 404, 405, 410, 422, 501]);

/** Mutable state of one sync run, shared by the steps below. */
interface SyncRun {
  client: FhirClient;
  cache: ResourceCache;
  source: string;
  runId: number;
  log: SmartLogger;
  started: number;
  counts: Record<string, number>;
  errors: Record<string, string | number>;
  skipped: Record<string, number>;
  failedTypes: Set<string>;
  syncedTypes: Set<string>;
  medicationRefs: Set<string>;
  seenMedications: Set<string>;
  documents: FhirResource[];
}

function bump(run: SyncRun, type: string, n: number): void {
  run.counts[type] = (run.counts[type] ?? 0) + n;
}

/** Records a failed request; 401 aborts the run, skippable statuses are not errors. */
function fail(run: SyncRun, key: string, type: string, error: unknown): void {
  if (error instanceof SmartHttpError && error.status === 401) throw error;
  run.failedTypes.add(type);
  const status = error instanceof SmartHttpError ? error.status : "exception";
  if (typeof status === "number" && SKIPPABLE.has(status)) {
    run.skipped[key] = status;
  } else {
    run.errors[key] = status;
    run.log("sync.request_failed", { source: run.source, type, status });
  }
}

async function storeBatch(run: SyncRun, batch: FhirResource[]): Promise<void> {
  await run.cache.upsert(
    run.source,
    run.runId,
    batch.map((resource) => ({
      resource,
      effectiveAt: resourceDate(resource),
    })),
  );
}

/** Collects medication references and documents worth a follow-up fetch. */
function noteResource(run: SyncRun, r: FhirResource): void {
  const ref = field(r, "medicationReference", referenceSchema)?.reference;
  if (hasText(ref) && !ref.startsWith("#")) {
    const medication = /(Medication\/[^/]+)$/.exec(ref)?.[1];
    if (medication !== undefined) run.medicationRefs.add(medication);
  }
  if (r.resourceType === "Medication" && hasText(r.id))
    run.seenMedications.add(`Medication/${r.id}`);
  if (
    r.resourceType === "DocumentReference" ||
    (r.resourceType === "DiagnosticReport" &&
      Array.isArray(r.presentedForm) &&
      r.presentedForm.length > 0)
  ) {
    run.documents.push(r);
  }
}

async function syncPatient(run: SyncRun, patientId: string): Promise<void> {
  try {
    const patient = await run.client.read("Patient", patientId);
    await storeBatch(run, [patient]);
    bump(run, "Patient", 1);
  } catch (error) {
    fail(run, "Patient", "Patient", error);
  }
}

/** One paged search, stored in batches of 200. */
async function syncSearch(
  run: SyncRun,
  s: SyncSearch,
  patientId: string,
): Promise<void> {
  run.syncedTypes.add(s.type);
  let batch: FhirResource[] = [];
  try {
    for await (const r of run.client.search(s.type, {
      [s.patientParam ?? "patient"]: patientId,
      ...s.params,
    })) {
      batch.push(r);
      noteResource(run, r);
      if (batch.length >= 200) {
        await storeBatch(run, batch);
        bump(run, r.resourceType, batch.length);
        batch = [];
      }
    }
    if (batch.length > 0) {
      for (const r of batch) bump(run, r.resourceType, 1);
      await storeBatch(run, batch);
    }
  } catch (error) {
    fail(run, searchKey(s), s.type, error);
  }
}

/** Fetches Medication resources that requests referenced but the searches did not return. */
async function syncReferencedMedications(run: SyncRun): Promise<void> {
  const missing = [...run.medicationRefs].filter(
    (r) => !run.seenMedications.has(r),
  );
  if (missing.length > 0) run.syncedTypes.add("Medication");
  for (const reference of missing.slice(0, 500)) {
    try {
      const id = reference.split("/")[1];
      if (id === undefined) continue;
      const med = await run.client.read("Medication", id);
      await storeBatch(run, [med]);
      bump(run, "Medication", 1);
    } catch (error) {
      fail(run, "Medication", "Medication", error);
    }
  }
}

/** True when the cached note text was extracted from this exact version of `doc`. */
async function documentTextIsFresh(
  run: SyncRun,
  doc: FhirResource,
): Promise<boolean> {
  if (doc.id === undefined) return false;
  const cached = await run.cache.get(doc.resourceType, doc.id, run.source);
  const lastUpdated = doc.meta?.lastUpdated;
  if (
    cached === null ||
    cached.text === null ||
    cached.text === "" ||
    cached.lastUpdated === null ||
    lastUpdated === undefined ||
    lastUpdated === ""
  ) {
    return false;
  }
  return (
    cached.lastUpdated.getTime() === new Date(lastUpdated).getTime() &&
    cached.resource.meta?.lastUpdated === lastUpdated
  );
}

/** Extracts note text for the collected documents; returns how many were stored. */
async function extractDocuments(
  run: SyncRun,
  reuseText: boolean,
): Promise<number> {
  let extractedCount = 0;
  for (const doc of run.documents) {
    try {
      if (reuseText && (await documentTextIsFresh(run, doc))) continue;
      const extracted = await extractDocumentText(doc, run.client);
      if (extracted) {
        await run.cache.upsert(run.source, run.runId, [
          {
            resource: doc,
            text: extracted.text,
            effectiveAt: resourceDate(doc),
          },
        ]);
        extractedCount++;
      }
    } catch (error) {
      if (error instanceof SmartHttpError && error.status === 401) throw error;
      run.errors.documentText = (Number(run.errors.documentText) || 0) + 1;
    }
  }
  return extractedCount;
}

const describe = (o: Record<string, string | number>) =>
  Object.entries(o)
    .map(([t, s]) => `${t}:${s}`)
    .join(",");

/** Prunes rows the run did not see, closes the run record and logs the summary. */
async function finishSync(
  run: SyncRun,
  documentsExtracted: number,
): Promise<SyncResult> {
  const { cache, runId, source, counts, errors, skipped } = run;
  const complete = [...run.syncedTypes].filter((t) => !run.failedTypes.has(t));
  const pruned = await cache.pruneStale(source, runId, complete);
  const status = Object.keys(errors).length === 0 ? "ok" : "partial";
  await cache.finishRun(runId, {
    status,
    counts,
    errors: { ...errors, ...prefixKeys(skipped, "skipped:") },
  });
  run.log("sync.finished", {
    source,
    status,
    ms: Date.now() - run.started,
    resources: Object.values(counts).reduce((a, b) => a + b, 0),
    types: describe(counts),
    failed: describe(errors),
    skipped: describe(skipped),
    documentsExtracted,
    pruned,
  });
  return { runId, status, counts, errors, skipped, documentsExtracted, pruned };
}

/**
 * Pulls the patient compartment into the cache: Patient, every search in
 * `searches` (paged), referenced Medication resources, and note text for
 * DocumentReference / DiagnosticReport.presentedForm. Per-type 400/403/404
 * (scope not granted, type unsupported) is recorded and skipped; types that
 * synced fully have rows the run didn't see pruned. 401 aborts.
 * Logs only types, counts and status codes.
 */
export async function syncPatientCompartment(options: {
  client: FhirClient;
  cache: ResourceCache;
  /** Connection id (fhir_resources.source). */
  source: string;
  patientId: string;
  searches?: SyncSearch[];
  trigger?: string;
  extractDocuments?: boolean;
  /** Skip re-fetching note text when lastUpdated is unchanged (default true). */
  reuseDocumentText?: boolean;
  logger?: SmartLogger;
}): Promise<SyncResult> {
  const { client, cache, source, patientId } = options;
  const run: SyncRun = {
    client,
    cache,
    source,
    runId: await cache.startRun(source, options.trigger ?? "scheduled"),
    log: options.logger ?? defaultLogger,
    started: Date.now(),
    counts: {},
    errors: {},
    skipped: {},
    failedTypes: new Set(),
    syncedTypes: new Set(["Patient"]),
    medicationRefs: new Set(),
    seenMedications: new Set(),
    documents: [],
  };
  try {
    await syncPatient(run, patientId);
    for (const s of options.searches ?? USCDI_SEARCHES) {
      await syncSearch(run, s, patientId);
    }
    await syncReferencedMedications(run);
    const documentsExtracted =
      options.extractDocuments === false
        ? 0
        : await extractDocuments(run, options.reuseDocumentText !== false);
    return await finishSync(run, documentsExtracted);
  } catch (error) {
    const status = error instanceof SmartHttpError ? error.status : "exception";
    run.errors.fatal = status;
    await cache.finishRun(run.runId, {
      status: "error",
      counts: run.counts,
      errors: run.errors,
    });
    run.log("sync.failed", { source, status });
    throw error;
  }
}

function prefixKeys<T>(o: Record<string, T>, prefix: string) {
  return Object.fromEntries(Object.entries(o).map(([k, v]) => [prefix + k, v]));
}
