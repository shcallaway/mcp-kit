import { extractDocumentText } from "./documents.js";
import type { FhirClient } from "./fhir.js";
import { resourceDate } from "./format.js";
import { SmartHttpError } from "./http.js";
import { defaultLogger, type SmartLogger } from "./log.js";
import type { ResourceCache } from "./resource-cache.js";
import type { FhirResource, Reference } from "./types.js";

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
  const log = options.logger ?? defaultLogger;
  const searches = options.searches ?? USCDI_SEARCHES;
  const started = Date.now();
  const runId = await cache.startRun(source, options.trigger ?? "scheduled");
  const counts: Record<string, number> = {};
  const errors: Record<string, string | number> = {};
  const skipped: Record<string, number> = {};
  const fail = (key: string, type: string, error: unknown) => {
    if (error instanceof SmartHttpError && error.status === 401) throw error;
    failedTypes.add(type);
    const status = error instanceof SmartHttpError ? error.status : "exception";
    if (typeof status === "number" && SKIPPABLE.has(status)) {
      skipped[key] = status;
    } else {
      errors[key] = status;
      log("sync.request_failed", { source, type, status });
    }
  };
  const failedTypes = new Set<string>();
  const syncedTypes = new Set<string>(["Patient"]);
  const medicationRefs = new Set<string>();
  const seenMedications = new Set<string>();
  const documents: FhirResource[] = [];
  const bump = (type: string, n: number) => {
    counts[type] = (counts[type] ?? 0) + n;
  };
  const store = async (batch: FhirResource[]) => {
    await cache.upsert(
      source,
      runId,
      batch.map((resource) => ({
        resource,
        effectiveAt: resourceDate(resource),
      })),
    );
  };
  const note = (r: FhirResource) => {
    const ref = (r.medicationReference as Reference | undefined)?.reference;
    if (ref && !ref.startsWith("#")) {
      const m = /(Medication\/[^/]+)$/.exec(ref);
      if (m) medicationRefs.add(m[1]!);
    }
    if (r.resourceType === "Medication" && r.id)
      seenMedications.add(`Medication/${r.id}`);
    if (
      r.resourceType === "DocumentReference" ||
      (r.resourceType === "DiagnosticReport" &&
        Array.isArray(r.presentedForm) &&
        r.presentedForm.length > 0)
    ) {
      documents.push(r);
    }
  };

  try {
    try {
      const patient = await client.read("Patient", patientId);
      await store([patient]);
      bump("Patient", 1);
    } catch (error) {
      fail("Patient", "Patient", error);
    }

    for (const s of searches) {
      const key = searchKey(s);
      syncedTypes.add(s.type);
      let batch: FhirResource[] = [];
      try {
        for await (const r of client.search(s.type, {
          [s.patientParam ?? "patient"]: patientId,
          ...s.params,
        })) {
          batch.push(r);
          note(r);
          if (batch.length >= 200) {
            await store(batch);
            bump(r.resourceType, batch.length);
            batch = [];
          }
        }
        if (batch.length > 0) {
          for (const r of batch) bump(r.resourceType, 1);
          await store(batch);
        }
      } catch (error) {
        fail(key, s.type, error);
      }
    }

    const missing = [...medicationRefs].filter((r) => !seenMedications.has(r));
    if (missing.length > 0) syncedTypes.add("Medication");
    for (const reference of missing.slice(0, 500)) {
      try {
        const [, id] = reference.split("/");
        const med = await client.read("Medication", id!);
        await store([med]);
        bump("Medication", 1);
      } catch (error) {
        fail("Medication", "Medication", error);
      }
    }

    let documentsExtracted = 0;
    if (options.extractDocuments !== false) {
      for (const doc of documents) {
        try {
          if (options.reuseDocumentText !== false) {
            const cached = await cache.get(doc.resourceType, doc.id!, source);
            if (
              cached?.text &&
              cached.lastUpdated &&
              doc.meta?.lastUpdated &&
              cached.lastUpdated.getTime() ===
                new Date(doc.meta.lastUpdated).getTime() &&
              cached.resource.meta?.lastUpdated === doc.meta.lastUpdated
            ) {
              continue;
            }
          }
          const extracted = await extractDocumentText(doc, client);
          if (extracted) {
            await cache.upsert(source, runId, [
              {
                resource: doc,
                text: extracted.text,
                effectiveAt: resourceDate(doc),
              },
            ]);
            documentsExtracted++;
          }
        } catch (error) {
          if (error instanceof SmartHttpError && error.status === 401)
            throw error;
          errors.documentText = (Number(errors.documentText) || 0) + 1;
        }
      }
    }

    const complete = [...syncedTypes].filter((t) => !failedTypes.has(t));
    const pruned = await cache.pruneStale(source, runId, complete);
    const status = Object.keys(errors).length === 0 ? "ok" : "partial";
    await cache.finishRun(runId, {
      status,
      counts,
      errors: { ...errors, ...prefixKeys(skipped, "skipped:") },
    });
    log("sync.finished", {
      source,
      status,
      ms: Date.now() - started,
      resources: Object.values(counts).reduce((a, b) => a + b, 0),
      types: Object.entries(counts)
        .map(([t, n]) => `${t}:${n}`)
        .join(","),
      failed: Object.entries(errors)
        .map(([t, s]) => `${t}:${s}`)
        .join(","),
      skipped: Object.entries(skipped)
        .map(([t, s]) => `${t}:${s}`)
        .join(","),
      documentsExtracted,
      pruned,
    });
    return {
      runId,
      status,
      counts,
      errors,
      skipped,
      documentsExtracted,
      pruned,
    };
  } catch (error) {
    const status = error instanceof SmartHttpError ? error.status : "exception";
    errors.fatal = status;
    await cache.finishRun(runId, { status: "error", counts, errors });
    log("sync.failed", { source, status });
    throw error;
  }
}

function prefixKeys<T>(o: Record<string, T>, prefix: string) {
  return Object.fromEntries(Object.entries(o).map(([k, v]) => [prefix + k, v]));
}
