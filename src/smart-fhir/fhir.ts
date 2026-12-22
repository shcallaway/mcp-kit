import { type FetchLike, SmartHttpError, sleep, trimSlash } from "./http.js";
import { z } from "zod";

import { hasText } from "../text.js";
import { bundleSchema, fhirResourceSchema } from "./schemas.js";
import type { FhirResource } from "./types.js";

const binarySchema = z.looseObject({
  resourceType: z.string(),
  contentType: z.string().optional(),
  data: z.string().optional(),
});

export interface FhirClientOptions {
  /** FHIR R4 base URL (the `aud`). */
  baseUrl: string;
  /**
   * Returns a bearer token. `rejected` is set to the token the server just
   * answered 401 to, so the caller refreshes unless it already has a newer
   * one. Typically
   * `(rejected) => store.getAccessToken(id, refresher, { rejected })`.
   */
  getAccessToken: (rejected?: string) => Promise<string>;
  fetch?: FetchLike;
  /** Retries for 429/5xx/network errors (default 3, exponential backoff). */
  maxRetries?: number;
  /** Per-request timeout (default 60s). */
  timeoutMs?: number;
  /** Stop paging after this many pages per search (default 200). */
  maxPages?: number;
}

/**
 * Minimal read-only FHIR R4 client: GET only, bearer auth with one forced
 * refresh on 401, retries with backoff, and Bundle `next` paging that
 * refuses to follow links off the server's origin (the token would leak).
 */
const isRetryableStatus = (status: number) => status === 429 || status >= 500;

/** Delay before retrying a 429/5xx: Retry-After (capped at 60s) or exponential backoff. */
function retryDelayMs(res: Response, attempt: number): number {
  const retryAfter = Number(res.headers.get("retry-after"));
  return Number.isFinite(retryAfter) && retryAfter > 0
    ? Math.min(retryAfter, 60) * 1000
    : 500 * 2 ** attempt;
}

export class FhirClient {
  readonly baseUrl: string;
  private readonly origin: string;
  private readonly doFetch: FetchLike;

  constructor(private readonly options: FhirClientOptions) {
    this.baseUrl = trimSlash(options.baseUrl);
    this.origin = new URL(this.baseUrl).origin;
    this.doFetch = options.fetch ?? fetch;
  }

  private resolve(pathOrUrl: string): string {
    const url = /^https?:\/\//.test(pathOrUrl)
      ? pathOrUrl
      : `${this.baseUrl}/${pathOrUrl.replace(/^\/+/, "")}`;
    if (new URL(url).origin !== this.origin) {
      throw new SmartHttpError("Refusing cross-origin FHIR URL", 400);
    }
    return url;
  }

  /** GET returning the raw Response (2xx only). */
  async getRaw(
    pathOrUrl: string,
    accept = "application/fhir+json",
    /** Resource type for error messages (never the URL: it holds ids). */
    label = "request",
  ): Promise<Response> {
    const url = this.resolve(pathOrUrl);
    const maxRetries = this.options.maxRetries ?? 3;
    let rejected: string | undefined;
    let retried401 = false;
    for (let attempt = 0; ; attempt++) {
      const token = await this.options.getAccessToken(rejected);
      let res: Response;
      try {
        res = await this.doFetch(url, {
          headers: { accept, authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(this.options.timeoutMs ?? 60_000),
        });
      } catch (error) {
        if (attempt < maxRetries) {
          await sleep(500 * 2 ** attempt);
          continue;
        }
        throw new SmartHttpError(
          `FHIR ${label} failed: ${error instanceof Error ? error.name : "network error"}`,
          0,
        );
      }
      if (res.ok) return res;
      await res.body?.cancel().catch(() => undefined);
      if (res.status === 401 && !retried401) {
        retried401 = true;
        rejected = token;
        continue;
      }
      if (isRetryableStatus(res.status) && attempt < maxRetries) {
        await sleep(retryDelayMs(res, attempt));
        continue;
      }
      throw new SmartHttpError(
        `FHIR ${label} failed: ${res.status}`,
        res.status,
      );
    }
  }

  async read(type: string, id: string): Promise<FhirResource> {
    const res = await this.getRaw(
      `${type}/${encodeURIComponent(id)}`,
      "application/fhir+json",
      type,
    );
    const parsed = fhirResourceSchema.safeParse(await res.json());
    if (!parsed.success)
      throw new SmartHttpError(
        `FHIR ${type} read returned an invalid resource`,
        res.status,
      );
    return parsed.data;
  }

  /**
   * Every resource matching a search, following `Bundle.link[next]`.
   * Yields entries with search.mode "match" or "include" (OperationOutcome
   * entries are skipped).
   */
  async *search(
    type: string,
    params: Record<string, string | string[]> = {},
  ): AsyncGenerator<FhirResource> {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      for (const value of Array.isArray(v) ? v : [v]) qs.append(k, value);
    }
    let next: string | undefined =
      `${type}${qs.size > 0 ? `?${qs.toString()}` : ""}`;
    const maxPages = this.options.maxPages ?? 200;
    for (let page = 0; hasText(next) && page < maxPages; page++) {
      const res = await this.getRaw(next, "application/fhir+json", type);
      const parsed = bundleSchema.safeParse(await res.json());
      if (!parsed.success)
        throw new SmartHttpError(
          `FHIR ${type} search returned an invalid bundle`,
          res.status,
        );
      const bundle = parsed.data;
      for (const entry of bundle.entry ?? []) {
        const r = entry.resource;
        if (r === undefined || r.resourceType === "OperationOutcome") continue;
        yield r;
      }
      next = bundle.link?.find((l) => l.relation === "next")?.url;
    }
  }

  async searchAll(
    type: string,
    params: Record<string, string | string[]> = {},
  ): Promise<FhirResource[]> {
    const out: FhirResource[] = [];
    for await (const r of this.search(type, params)) out.push(r);
    return out;
  }

  /**
   * Binary content. Asks for the FHIR JSON form (portable: base64 `data` +
   * `contentType`) and falls back to the raw body when the server returns
   * the bytes directly.
   */
  async binary(ref: string): Promise<{ contentType: string; data: Buffer }> {
    const path = ref.startsWith("Binary/") ? ref : this.resolve(ref);
    const res = await this.getRaw(
      path,
      "application/fhir+json, */*;q=0.8",
      "Binary",
    );
    const ct = res.headers.get("content-type") ?? "";
    if (ct.includes("json")) {
      const json: unknown = await res.json();
      const binary = binarySchema.safeParse(json);
      if (binary.success && binary.data.resourceType === "Binary") {
        return {
          contentType: binary.data.contentType ?? "application/octet-stream",
          data: Buffer.from(binary.data.data ?? "", "base64"),
        };
      }
      return { contentType: ct, data: Buffer.from(JSON.stringify(json)) };
    }
    return { contentType: ct, data: Buffer.from(await res.arrayBuffer()) };
  }
}
