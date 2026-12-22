// FHIR R4 → compact text for MCP tool output. Every line ends with the
// resource reference ("Observation/abc") and leads with its date, so answers
// can cite id + date.
import { z } from "zod";

import { hasText } from "../text.js";
import {
  codeableConceptList,
  codeableConceptSchema,
  field,
  fhirResourceSchema,
  periodSchema,
  quantitySchema,
  rangeSchema,
  ratioSchema,
  referenceSchema,
  refRangeSchema,
} from "./schemas.js";
import type {
  CodeableConcept,
  Coding,
  FhirResource,
  Quantity,
} from "./types.js";

export const SYSTEMS = {
  loinc: "http://loinc.org",
  rxnorm: "http://www.nlm.nih.gov/research/umls/rxnorm",
  snomed: "http://snomed.info/sct",
  icd10: "http://hl7.org/fhir/sid/icd-10-cm",
  cvx: "http://hl7.org/fhir/sid/cvx",
} as const;

type Fields = Record<string, unknown>;

const ccField = (x: Fields | undefined, key: string) =>
  field(x, key, codeableConceptSchema);

const fieldList = <T extends z.ZodType>(schema: T) => z.array(schema);
const protocolSchema = fieldList(
  z.object({ doseNumberPositiveInt: z.number().optional() }),
);
const reactionSchema = fieldList(
  z.object({ manifestation: codeableConceptList.optional() }),
);
const dosageSchema = fieldList(
  z.object({
    text: z.string().optional(),
    patientInstruction: z.string().optional(),
  }),
);
const nameSchema = fieldList(
  z.object({
    use: z.string().optional(),
    text: z.string().optional(),
    given: z.array(z.string()).optional(),
    family: z.string().optional(),
  }),
);
const componentSchema = fieldList(z.record(z.string(), z.unknown()));

export function codingFor(
  cc: CodeableConcept | undefined,
  system: string,
): Coding | undefined {
  return cc?.coding?.find((c) => c.system === system && hasText(c.code));
}

/** Human label for a CodeableConcept: text, else first display, else code. */
export function codeText(concept: CodeableConcept | undefined): string {
  if (!concept) return "";
  return (
    concept.text ??
    concept.coding?.find((c) => hasText(c.display))?.display ??
    concept.coding?.find((c) => hasText(c.code))?.code ??
    ""
  );
}

const SYSTEM_LABELS: [string, string][] = [
  [SYSTEMS.loinc, "LOINC"],
  [SYSTEMS.rxnorm, "RxNorm"],
  [SYSTEMS.snomed, "SNOMED"],
  [SYSTEMS.icd10, "ICD-10"],
  ["http://hl7.org/fhir/sid/icd-10", "ICD-10"],
  [SYSTEMS.cvx, "CVX"],
];

/** "LOINC 4548-4" for the first well-known coding, else "". */
export function codeLabel(cc: CodeableConcept | undefined): string {
  for (const [system, label] of SYSTEM_LABELS) {
    const c = codingFor(cc, system);
    if (c) return `${label} ${c.code}`;
  }
  return "";
}

/** YYYY-MM-DD (or the partial date FHIR gave). */
export function fhirDate(value: unknown): string {
  return typeof value === "string" ? value.slice(0, 10) : "";
}

function periodStart(v: unknown): string | undefined {
  const parsed = periodSchema.safeParse(v);
  return parsed.success ? parsed.data.start : undefined;
}

/**
 * Clinically relevant date for sorting and citing (ISO string), across
 * resource types; falls back to meta.lastUpdated.
 */
export function resourceDate(r: FhirResource): string | null {
  const x = r;
  const candidates: unknown[] = [
    x.effectiveDateTime,
    x.effectiveInstant,
    periodStart(x.effectivePeriod),
    x.occurrenceDateTime,
    x.performedDateTime,
    periodStart(x.performedPeriod),
    x.onsetDateTime,
    periodStart(x.onsetPeriod),
    x.recordedDate,
    x.authoredOn,
    x.whenHandedOver,
    x.whenPrepared,
    x.dateAsserted,
    x.issued,
    periodStart(x.period),
    x.date,
    x.birthDate,
    r.meta?.lastUpdated,
  ];
  const found = candidates.find((c) => typeof c === "string" && c.length >= 4);
  return typeof found === "string" ? found : null;
}

export function ref(r: FhirResource): string {
  return `${r.resourceType}/${r.id ?? "?"}`;
}

export function formatQuantity(q: Quantity | undefined): string {
  if (q?.value === undefined) return "";
  return `${q.comparator ?? ""}${q.value}${quantityUnit(q)}`;
}

function quantityUnit(q: Quantity): string {
  if (hasText(q.unit)) return ` ${q.unit}`;
  if (hasText(q.code)) return ` ${q.code}`;
  return "";
}

function valueText(x: Record<string, unknown>): string {
  const quantity = field(x, "valueQuantity", quantitySchema);
  if (quantity) return formatQuantity(quantity);
  const concept = ccField(x, "valueCodeableConcept");
  if (concept) return codeText(concept);
  if (typeof x.valueString === "string") return x.valueString;
  if (typeof x.valueBoolean === "boolean") return x.valueBoolean ? "yes" : "no";
  if (typeof x.valueInteger === "number") return String(x.valueInteger);
  const range = field(x, "valueRange", rangeSchema);
  if (range) {
    const r = range;
    return `${formatQuantity(r.low)}–${formatQuantity(r.high)}`;
  }
  const ratio = field(x, "valueRatio", ratioSchema);
  if (ratio) {
    const r = ratio;
    return `${formatQuantity(r.numerator)}/${formatQuantity(r.denominator)}`;
  }
  if (typeof x.valueDateTime === "string") return fhirDate(x.valueDateTime);
  return "";
}

/** Observation value, incl. components (blood pressure "120/80 mmHg"). */
export function observationValue(obs: FhirResource): string {
  const x = obs;
  const v = valueText(x);
  if (v) return v;
  const comps = field(x, "component", componentSchema) ?? [];
  if (comps.length > 0) {
    return comps
      .map((c) => `${codeText(ccField(c, "code"))} ${valueText(c)}`.trim())
      .join("; ");
  }
  const absent = codeText(ccField(x, "dataAbsentReason"));
  return absent ? `(${absent})` : "";
}

const refRangeList = fieldList(refRangeSchema);

export function referenceRangeText(obs: FhirResource): string {
  const rr = field(obs, "referenceRange", refRangeList)?.[0];
  if (!rr) return "";
  if (hasText(rr.text)) return rr.text;
  const low = rr.low?.value;
  const high = rr.high?.value;
  const unit = rr.high?.unit ?? rr.low?.unit ?? "";
  if (low !== undefined && high !== undefined)
    return withUnit(`${low}–${high}`, unit);
  if (low !== undefined) return withUnit(`≥${low}`, unit);
  if (high !== undefined) return withUnit(`≤${high}`, unit);
  return "";
}

function withUnit(text: string, unit: string): string {
  return unit ? `${text} ${unit}` : text;
}

const FLAG_CODES = new Set(["H", "HH", "L", "LL", "A", "AA", "HU", "LU"]);

/**
 * Abnormal flag: the server's interpretation code (H/L/HH/LL/A), else
 * computed from a numeric value against the reference range. "" = normal or
 * unknown.
 */
export function labFlag(obs: FhirResource): string {
  const x = obs;
  const interp = field(x, "interpretation", codeableConceptList) ?? [];
  const coded = interp
    .flatMap((concept) => concept.coding ?? [])
    .find((c) => hasText(c.code) && FLAG_CODES.has(c.code.toUpperCase()));
  const flagCode = coded?.code;
  if (hasText(flagCode)) return flagCode.toUpperCase();
  const value = field(x, "valueQuantity", quantitySchema)?.value;
  const rr = field(x, "referenceRange", refRangeList)?.[0];
  if (typeof value === "number" && rr) {
    if (rr.low?.value !== undefined && value < rr.low.value) return "L";
    if (rr.high?.value !== undefined && value > rr.high.value) return "H";
  }
  return "";
}

/** "2024-03-01 Hemoglobin A1c (LOINC 4548-4): 5.9 % [ref 4.0–5.6] H — Observation/x" */
export function formatLab(obs: FhirResource): string {
  const x = obs;
  const date = fhirDate(resourceDate(obs));
  const name = codeText(ccField(x, "code")) || "Observation";
  const code = codeLabel(ccField(x, "code"));
  const value = observationValue(obs);
  const range = referenceRangeText(obs);
  const flag = labFlag(obs);
  const status =
    typeof x.status === "string" &&
    x.status !== "" &&
    x.status !== "final" &&
    x.status !== "amended"
      ? ` (${x.status})`
      : "";
  return `${date} ${name}${code ? ` (${code})` : ""}: ${value}${
    range ? ` [ref ${range}]` : ""
  }${flag ? ` ${flag}` : ""}${status} — ${ref(obs)}`.trim();
}

function byDateDesc(a: FhirResource, b: FhirResource): number {
  return (resourceDate(b) ?? "").localeCompare(resourceDate(a) ?? "");
}

export function formatLabs(observations: FhirResource[]): string {
  return observations.toSorted(byDateDesc).map(formatLab).join("\n");
}

/** "2023-05-02 Type 2 diabetes (ICD-10 E11.9) — active, confirmed; onset 2021-01 — Condition/x" */
export function formatCondition(c: FhirResource): string {
  const x = c;
  const name = codeText(ccField(x, "code")) || "Condition";
  const code = codeLabel(ccField(x, "code"));
  const clinical = codingFor(
    ccField(x, "clinicalStatus"),
    "http://terminology.hl7.org/CodeSystem/condition-clinical",
  )?.code;
  const verification = codingFor(
    ccField(x, "verificationStatus"),
    "http://terminology.hl7.org/CodeSystem/condition-ver-status",
  )?.code;
  const onset = fhirDate(x.onsetDateTime ?? periodStart(x.onsetPeriod));
  const abated = fhirDate(
    x.abatementDateTime ?? periodStart(x.abatementPeriod),
  );
  const parts = [
    [clinical, verification].filter(Boolean).join(", "),
    onset ? `onset ${onset}` : "",
    abated ? `resolved ${abated}` : "",
  ].filter(Boolean);
  const recorded = fhirDate(x.recordedDate ?? resourceDate(c));
  return `${recorded} ${name}${code ? ` (${code})` : ""}${
    parts.length ? ` — ${parts.join("; ")}` : ""
  } — ${ref(c)}`.trim();
}

export function formatConditions(conditions: FhirResource[]): string {
  return conditions.toSorted(byDateDesc).map(formatCondition).join("\n");
}

/** "2021-04-10 COVID-19 mRNA (CVX 208) — completed, dose 2 — Immunization/x" */
export function formatImmunization(i: FhirResource): string {
  const x = i;
  const name = codeText(ccField(x, "vaccineCode")) || "Immunization";
  const code = codeLabel(ccField(x, "vaccineCode"));
  const dose = field(x, "protocolApplied", protocolSchema)?.[0]
    ?.doseNumberPositiveInt;
  const doseText = dose === undefined ? "" : `dose ${dose}`;
  const detail = [typeof x.status === "string" ? x.status : "", doseText]
    .filter(Boolean)
    .join(", ");
  return `${fhirDate(resourceDate(i))} ${name}${code ? ` (${code})` : ""}${
    detail === "" ? "" : ` — ${detail}`
  } — ${ref(i)}`.trim();
}

export function formatImmunizations(items: FhirResource[]): string {
  return items.toSorted(byDateDesc).map(formatImmunization).join("\n");
}

/** "Penicillin — high criticality; hives — AllergyIntolerance/x" */
export function formatAllergy(a: FhirResource): string {
  const x = a;
  const name = codeText(ccField(x, "code")) || "Allergy";
  const reactions = (field(x, "reaction", reactionSchema) ?? [])
    .flatMap((r) => r.manifestation ?? [])
    .map(codeText)
    .filter(Boolean);
  const clinical = codingFor(
    ccField(x, "clinicalStatus"),
    "http://terminology.hl7.org/CodeSystem/allergyintolerance-clinical",
  )?.code;
  const parts = [
    clinical,
    typeof x.criticality === "string" ? `${x.criticality} criticality` : "",
    reactions.join(", "),
  ].filter(Boolean);
  return `${fhirDate(resourceDate(a))} ${name}${
    parts.length ? ` — ${parts.join("; ")}` : ""
  } — ${ref(a)}`.trim();
}

// ---------------------------------------------------------------------------
// Medications: MedicationRequest / MedicationStatement / MedicationDispense
// merged by RxNorm code
// ---------------------------------------------------------------------------

function medicationConcept(
  r: FhirResource,
  medications: Map<string, FhirResource>,
): CodeableConcept | undefined {
  const x = r;
  const direct = ccField(x, "medicationCodeableConcept");
  if (direct) return direct;
  const medicationReference = field(x, "medicationReference", referenceSchema);
  const reference = medicationReference?.reference;
  if (!hasText(reference)) return undefined;
  if (reference.startsWith("#")) {
    const contained = field(
      x,
      "contained",
      fieldList(fhirResourceSchema),
    )?.find((c) => `#${c.id}` === reference);
    return ccField(contained, "code");
  }
  const med = medications.get(reference.replace(/^.*?(Medication\/)/, "$1"));
  const concept = ccField(med, "code");
  if (concept) return concept;
  const display = medicationReference?.display;
  return hasText(display) ? { text: display } : undefined;
}

function dosageText(r: FhirResource): string {
  const x = r;
  const d = (
    field(x, "dosageInstruction", dosageSchema) ??
    field(x, "dosage", dosageSchema)
  )?.[0];
  return d?.text ?? d?.patientInstruction ?? "";
}

export interface MedicationGroup {
  key: string;
  name: string;
  rxnorm: string | null;
  status: string;
  dosage: string;
  firstDate: string;
  lastDate: string;
  refs: string[];
  requests: number;
  statements: number;
  dispenses: number;
}

const activeRank = (status: string) => (status === "active" ? 0 : 1);

function medicationName(
  r: FhirResource,
  concept: CodeableConcept | undefined,
): string {
  const unresolved = field(
    r,
    "medicationReference",
    referenceSchema,
  )?.reference;
  return (
    codeText(concept) ||
    (hasText(unresolved) ? `${unresolved} (unresolved)` : "Unknown medication")
  );
}

/** Folds one medication resource into its group: counts, date span, latest status and sig. */
function addToGroup(
  g: MedicationGroup & { latest: string },
  r: FhirResource,
  date: string,
): void {
  g.refs.push(ref(r));
  if (r.resourceType === "MedicationRequest") g.requests++;
  else if (r.resourceType === "MedicationStatement") g.statements++;
  else if (r.resourceType === "MedicationDispense") g.dispenses++;
  if (date && (!g.firstDate || date < g.firstDate)) g.firstDate = date;
  if (date >= g.lastDate) g.lastDate = date;
  // Latest request/statement drives status and sig; fills don't.
  if (r.resourceType !== "MedicationDispense" && date >= g.latest) {
    g.latest = date;
    const status = r.status;
    if (typeof status === "string") g.status = status;
    g.dosage = dosageText(r) || g.dosage;
  } else if (!g.dosage) {
    g.dosage = dosageText(r);
  }
}

/**
 * Groups medication resources by RxNorm code (else by lower-cased name).
 * Pass Medication resources too, so medicationReference resolves.
 */
export function groupMedications(resources: FhirResource[]): MedicationGroup[] {
  const meds = new Map<string, FhirResource>();
  for (const r of resources) {
    if (r.resourceType === "Medication" && hasText(r.id))
      meds.set(`Medication/${r.id}`, r);
  }
  const groups = new Map<string, MedicationGroup & { latest: string }>();
  const sorted = resources
    .filter((r) => r.resourceType !== "Medication")
    .toSorted((a, b) =>
      (resourceDate(a) ?? "").localeCompare(resourceDate(b) ?? ""),
    );
  for (const r of sorted) {
    const concept = medicationConcept(r, meds);
    const rx = codingFor(concept, SYSTEMS.rxnorm)?.code ?? null;
    const name = medicationName(r, concept);
    const key = hasText(rx) ? `rxnorm:${rx}` : `name:${name.toLowerCase()}`;
    const date = fhirDate(resourceDate(r));
    let g = groups.get(key);
    if (!g) {
      g = {
        key,
        name,
        rxnorm: rx,
        status: "",
        dosage: "",
        firstDate: date,
        lastDate: date,
        refs: [],
        requests: 0,
        statements: 0,
        dispenses: 0,
        latest: "",
      };
      groups.set(key, g);
    }
    addToGroup(g, r, date);
  }
  return [...groups.values()]
    .map(({ latest: _latest, ...g }) => g)
    .toSorted(
      (a, b) =>
        activeRank(a.status) - activeRank(b.status) ||
        b.lastDate.localeCompare(a.lastDate),
    );
}

/** "Metformin 500 MG (RxNorm 861007) — active; 1 tab BID; 2019-02-01→2024-05-03; 3 requests, 5 fills — MedicationRequest/a, …" */
/** One medication group as a line (see formatMedications). */
export function formatMedicationGroup(g: MedicationGroup): string {
  const counts = [
    g.requests ? `${g.requests} request${g.requests > 1 ? "s" : ""}` : "",
    g.statements
      ? `${g.statements} statement${g.statements > 1 ? "s" : ""}`
      : "",
    g.dispenses ? `${g.dispenses} fill${g.dispenses > 1 ? "s" : ""}` : "",
  ].filter(Boolean);
  const span =
    g.firstDate && g.lastDate && g.firstDate !== g.lastDate
      ? `${g.firstDate}→${g.lastDate}`
      : g.lastDate;
  const parts = [g.status, g.dosage, span, counts.join(", ")].filter(Boolean);
  const refs =
    g.refs.length > 3
      ? `${g.refs.slice(-3).join(", ")} +${g.refs.length - 3} more`
      : g.refs.join(", ");
  return `${g.name}${hasText(g.rxnorm) ? ` (RxNorm ${g.rxnorm})` : ""} — ${parts.join("; ")} — ${refs}`;
}

export function formatMedications(resources: FhirResource[]): string {
  return groupMedications(resources).map(formatMedicationGroup).join("\n");
}

/** "Jane Q Doe, female, born 1980-01-02 — Patient/x" */
export function formatPatient(p: FhirResource): string {
  const x = p;
  const names = field(x, "name", nameSchema) ?? [];
  const n = names.find((v) => v.use === "official") ?? names[0];
  const name =
    n?.text ?? [...(n?.given ?? []), n?.family].filter(Boolean).join(" ");
  const gender = typeof x.gender === "string" ? x.gender : "";
  const born =
    typeof x.birthDate === "string" && x.birthDate !== ""
      ? `born ${x.birthDate}`
      : "";
  return [name, gender, born]
    .filter(Boolean)
    .join(", ")
    .concat(` — ${ref(p)}`);
}

/** Generic one-liner for any other resource (encounters, procedures, …). */
export function formatResource(r: FhirResource): string {
  const x = r;
  switch (r.resourceType) {
    case "Observation":
      return formatLab(r);
    case "Condition":
      return formatCondition(r);
    case "Immunization":
      return formatImmunization(r);
    case "AllergyIntolerance":
      return formatAllergy(r);
    case "Patient":
      return formatPatient(r);
    case "MedicationRequest":
    case "MedicationStatement":
    case "MedicationDispense":
      return formatMedications([r]);
  }
  const label =
    codeText(ccField(x, "code")) ||
    codeText(
      field(x, "type", codeableConceptList)?.[0] ?? ccField(x, "type"),
    ) ||
    codeText(ccField(x, "category")) ||
    (typeof x.description === "string" ? x.description : "") ||
    (typeof x.title === "string" ? x.title : "") ||
    r.resourceType;
  const status = typeof x.status === "string" ? ` — ${x.status}` : "";
  return `${fhirDate(resourceDate(r))} ${label}${status} — ${ref(r)}`.trim();
}
