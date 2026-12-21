import type { FhirClient } from "./fhir.js";
import type { FhirResource } from "./types.js";

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const code =
        e[1] === "x" || e[1] === "X"
          ? Number.parseInt(e.slice(2), 16)
          : Number.parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

function tidy(s: string): string {
  return s
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** HTML/XHTML/XML (incl. C-CDA) → plain text, keeping block breaks. */
export function markupToText(markup: string): string {
  return tidy(
    decodeEntities(
      markup
        .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
        .replace(/<!--[\s\S]*?-->/g, "")
        .replace(/<br\s*\/?>/gi, "\n")
        .replace(
          /<\/(p|div|tr|li|h[1-6]|section|paragraph|item|title|table)>/gi,
          "\n",
        )
        .replace(/<(td|th)[^>]*>/gi, " ")
        .replace(/<[^>]+>/g, ""),
    ),
  );
}

/** Crude RTF → text (control words and groups dropped). */
export function rtfToText(rtf: string): string {
  return tidy(
    rtf
      .replace(/\\par[d]?/g, "\n")
      .replace(/\{\\\*[^{}]*\}/g, "")
      .replace(/\\'([0-9a-f]{2})/gi, (_, h: string) =>
        String.fromCharCode(Number.parseInt(h, 16)),
      )
      .replace(/\\[a-z]+-?\d* ?/gi, "")
      .replace(/[{}]/g, ""),
  );
}

/** Lower-cased media type without parameters ("Text/HTML; charset=x" gives "text/html"). */
function mediaType(contentType: string): string {
  return contentType.toLowerCase().split(";", 1)[0]?.trim() ?? "";
}

/**
 * Bytes + content type → text, or null when unsupported (PDF, images).
 * No external parsers: the kit has no runtime dependencies.
 */
export function attachmentToText(
  contentType: string,
  data: Buffer,
): string | null {
  const ct = mediaType(contentType);
  const text = data.toString("utf8");
  if (ct === "text/plain" || ct === "text/markdown") return tidy(text);
  if (ct === "text/html" || ct === "application/xhtml+xml")
    return markupToText(text);
  if (ct.endsWith("xml")) return markupToText(text);
  if (ct === "text/rtf" || ct === "application/rtf") return rtfToText(text);
  if (ct.startsWith("text/")) return tidy(text);
  return null;
}

interface Attachment {
  contentType?: string;
  data?: string;
  url?: string;
  title?: string;
}

const PREFERRED = [
  "text/plain",
  "text/html",
  "application/xhtml+xml",
  "text/rtf",
  "application/rtf",
  "application/xml",
  "text/xml",
];

function rank(a: Attachment): number {
  const ct = mediaType(a.contentType ?? "");
  const i = PREFERRED.indexOf(ct);
  if (i !== -1) return i;
  return ct.endsWith("xml") ? PREFERRED.length : 99;
}

/**
 * Text of a DocumentReference (clinical notes), or of a DiagnosticReport's
 * `presentedForm`. Picks the most text-friendly attachment, inline `data`
 * first, else fetches the Binary. Returns null when nothing is extractable.
 */
export async function extractDocumentText(
  resource: FhirResource,
  client: FhirClient,
  options: { maxBytes?: number } = {},
): Promise<{ text: string; contentType: string } | null> {
  const attachments: Attachment[] =
    resource.resourceType === "DocumentReference"
      ? (((resource.content as { attachment?: Attachment }[] | undefined) ?? [])
          .map((c) => c.attachment)
          .filter(Boolean) as Attachment[])
      : ((resource.presentedForm as Attachment[] | undefined) ?? []);
  const sorted = attachments.toSorted((a, b) => rank(a) - rank(b));
  const maxBytes = options.maxBytes ?? 5_000_000;
  for (const att of sorted) {
    let contentType = att.contentType ?? "";
    let data: Buffer | null = null;
    if (att.data) {
      data = Buffer.from(att.data, "base64");
    } else if (att.url) {
      try {
        const bin = await client.binary(att.url);
        data = bin.data;
        contentType = contentType || bin.contentType;
      } catch {
        continue;
      }
    }
    if (!data || data.length > maxBytes) continue;
    const text = attachmentToText(contentType, data);
    if (text) return { text, contentType };
  }
  return null;
}
