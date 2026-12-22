import { z } from "zod";

import { hasText } from "../text.js";
import { type FetchLike, SmartHttpError, safePath, trimSlash } from "./http.js";
import { smartConfigurationSchema } from "./schemas.js";
import type { SmartConfiguration } from "./types.js";

const metadataSchema = z.object({
  rest: z
    .array(
      z.object({
        security: z
          .object({
            extension: z
              .array(
                z.object({
                  url: z.string(),
                  extension: z
                    .array(
                      z.object({
                        url: z.string(),
                        valueUri: z.string().optional(),
                      }),
                    )
                    .optional(),
                }),
              )
              .optional(),
          })
          .optional(),
      }),
    )
    .optional(),
});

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
    const config = smartConfigurationSchema.safeParse(await res.json());
    if (
      config.success &&
      hasText(config.data.authorization_endpoint) &&
      hasText(config.data.token_endpoint)
    )
      return config.data;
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
  const statement = metadataSchema.safeParse(await meta.json());
  const ext = (statement.success ? statement.data.rest : undefined)
    ?.flatMap((r) => r.security?.extension ?? [])
    .find((e) => e.url === OAUTH_URIS);
  const uri = (name: string) =>
    ext?.extension?.find((e) => e.url === name)?.valueUri;
  const authorize = uri("authorize");
  const token = uri("token");
  const revoke = uri("revoke");
  if (!hasText(authorize) || !hasText(token)) {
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
