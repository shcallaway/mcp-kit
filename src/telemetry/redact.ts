// Secret scrubbing for everything the telemetry module exports. Runs before
// export (not in the collector) so a leaked token never leaves the process.

const MAX_BODY = 8_192;

const SECRET_PATTERNS: RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\bBasic\s+[A-Za-z0-9+/=]{8,}/gi,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\btskey-[A-Za-z0-9-]{8,}/g,
  /\bglpat-[A-Za-z0-9_-]{16,}/g,
  /\b(?:rk|pk|sk)_(?:live|test)_[A-Za-z0-9]{16,}/g,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/gi,
];

const KEYED_SECRET =
  /(["']?(?:[\w.-]*(?:token|secret|password|passwd|authorization|cookie|api[_-]?key|apikey|private[_-]?key|credential)[\w.-]*)["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&}\]]+)/gi;

const SECRET_KEY =
  /token|secret|password|passwd|authorization|cookie|api[_-]?key|apikey|private[_-]?key|credential|bearer|session/i;

export function redactString(input: string): string {
  let out = input.length > MAX_BODY ? `${input.slice(0, MAX_BODY)}…` : input;
  for (const pattern of SECRET_PATTERNS)
    out = out.replace(pattern, "[redacted]");
  return out.replace(KEYED_SECRET, "$1[redacted]");
}

export function isSecretKey(key: string): boolean {
  return SECRET_KEY.test(key);
}

type Attr = string | number | boolean;

/** Flatten one attribute value to an OTel-safe primitive, scrubbed. */
export function redactAttribute(key: string, value: unknown): Attr | undefined {
  if (value === undefined || value === null) return undefined;
  if (isSecretKey(key)) return "[redacted]";
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "string") return redactString(value);
  try {
    return redactString(JSON.stringify(value));
  } catch {
    return undefined;
  }
}

// Metadata mode (health, finance and messaging servers): only keys that
// describe an event, never free text or payload fields, leave the process.
const METADATA_KEYS = new Set([
  "level",
  "event",
  "status",
  "code",
  "duration_ms",
  "durationMs",
  "count",
  "tool",
  "job",
  "host",
  "method",
  "outcome",
  "attempt",
  "retries",
  "service",
  "component",
]);

export function metadataOnly(key: string, value: unknown): Attr | undefined {
  if (!METADATA_KEYS.has(key))
    return typeof value === "number" || typeof value === "boolean"
      ? value
      : undefined;
  if (typeof value === "string")
    return value.length > 80 ? undefined : redactString(value);
  return typeof value === "number" || typeof value === "boolean"
    ? value
    : undefined;
}

const ID_SEGMENT =
  /^(?:\d{3,}|[0-9a-f]{8}-[0-9a-f-]{27}|[0-9a-f]{16,}|[A-Za-z0-9_-]{24,})$/i;

/** Low-cardinality route: ids and tokens in path segments become ":id"; query strings are dropped. */
export function routeOf(rawUrl: string): string {
  const path = rawUrl.split("?")[0]?.split("#")[0] ?? "/";
  const base = path.startsWith("http") ? new URL(path).pathname : path;
  const segments = base.split("/").filter(Boolean).slice(0, 4);
  return `/${segments.map((s) => (ID_SEGMENT.test(s) ? ":id" : s.length > 40 ? ":id" : s)).join("/")}`;
}
