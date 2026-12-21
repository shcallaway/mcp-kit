import { type FetchLike, SmartHttpError, safePath, trimSlash } from "./http.js";
import type { FhirResource, SmartConfiguration } from "./types.js";

const OAUTH_URIS =
  "http://fhir-registry.smarthealthit.org/StructureDefinition/oauth-uris";

/**
 * SMART discovery for a FHIR base URL: `.well-known/smart-configuration`,
 * falling back to the oauth-uris extension in `/metadata` (older servers).
 */
export async function discoverSmartConfiguration(
  fhirBaseUrl: string,
  options: { fetch?: FetchLike; signal?: AbortSignal } = {},
): Promise<SmartConfiguration> {
  const doFetch = options.fetch ?? fetch;
  const base = trimSlash(fhirBaseUrl);
  const wellKnown = `${base}/.well-known/smart-configuration`;
  const res = await doFetch(wellKnown, {
    headers: { accept: "application/json" },
    signal: options.signal ?? null,
  });
  if (res.ok) {
    const config = (await res.json()) as SmartConfiguration;
    if (config.authorization_endpoint && config.token_endpoint) return config;
  }
  const meta = await doFetch(`${base}/metadata`, {
    headers: { accept: "application/fhir+json" },
    signal: options.signal ?? null,
  });
  if (!meta.ok) {
    throw new SmartHttpError(
      `SMART discovery failed for ${safePath(base)} (${res.status}/${meta.status})`,
      meta.status,
    );
  }
  const statement = (await meta.json()) as FhirResource & {
    rest?: {
      security?: {
        extension?: {
          url: string;
          extension?: { url: string; valueUri?: string }[];
        }[];
      };
    }[];
  };
  const ext = statement.rest
    ?.flatMap((r) => r.security?.extension ?? [])
    .find((e) => e.url === OAUTH_URIS);
  const uri = (name: string) =>
    ext?.extension?.find((e) => e.url === name)?.valueUri;
  const authorize = uri("authorize");
  const token = uri("token");
  const revoke = uri("revoke");
  if (!authorize || !token) {
    throw new SmartHttpError(
      `No SMART endpoints advertised by ${safePath(base)}`,
      404,
    );
  }
  return {
    authorization_endpoint: authorize,
    token_endpoint: token,
    ...(revoke === undefined ? {} : { revocation_endpoint: revoke }),
    capabilities: [],
  };
}

/** True when the server advertises every listed SMART capability. */
export function hasCapabilities(
  config: SmartConfiguration,
  ...capabilities: string[]
): boolean {
  const have = new Set(config.capabilities ?? []);
  return capabilities.every((c) => have.has(c));
}
