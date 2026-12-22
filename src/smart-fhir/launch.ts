import { createHash, randomBytes } from "node:crypto";

import { trimSlash } from "./http.js";
import type { SmartConfiguration } from "./types.js";

/** Read-only patient-access scopes for the USCDI resource set (SMART v1). */
export const PATIENT_READ_SCOPES = [
  "launch/patient",
  "openid",
  "fhirUser",
  "offline_access",
  "patient/*.read",
] as const;

export interface Pkce {
  verifier: string;
  challenge: string;
  method: "S256";
}

export function base64url(buf: Buffer): string {
  return buf.toString("base64url");
}

/** PKCE S256 pair (RFC 7636): 64-char verifier. */
export function createPkce(): Pkce {
  const verifier = base64url(randomBytes(48));
  const challenge = base64url(createHash("sha256").update(verifier).digest());
  return { verifier, challenge, method: "S256" };
}

/** Opaque, unguessable OAuth `state`. */
export function createState(): string {
  return base64url(randomBytes(24));
}

/**
 * Refuses any write scope (`*.write`, `*.*`, v2 `c`/`u`/`d`), so a read-only
 * server can't ask for more than it says.
 */
export function assertReadOnlyScopes(scope: string): void {
  for (const s of scope.split(/\s+/).filter(Boolean)) {
    const perm = /^(patient|user|system)\/[^.]+\.(.+)$/.exec(s)?.[2];
    if (perm === undefined) continue;
    const ok = perm === "read" || /^[rs]+(\?.*)?$/.test(perm);
    if (!ok) throw new Error(`Refusing non-read-only scope: ${s}`);
  }
}

export interface AuthorizeUrlOptions {
  config: SmartConfiguration;
  clientId: string;
  redirectUri: string;
  /** FHIR base URL; sent as `aud`. */
  fhirBaseUrl: string;
  scope: string | readonly string[];
  state: string;
  pkce: Pkce;
  /** Extra query parameters (e.g. Epic's `launch` or vendor hints). */
  extra?: Record<string, string>;
  /** Allow write scopes (default false: read-only guard). */
  allowWriteScopes?: boolean;
}

/** Standalone patient launch authorize URL with PKCE S256, state and aud. */
export function buildAuthorizeUrl(options: AuthorizeUrlOptions): string {
  const scope =
    typeof options.scope === "string"
      ? options.scope
      : options.scope.join(" ");
  if (options.allowWriteScopes !== true) assertReadOnlyScopes(scope);
  const methods = options.config.code_challenge_methods_supported;
  if (methods && methods.length > 0 && !methods.includes("S256")) {
    throw new Error("Server does not support PKCE S256");
  }
  const url = new URL(options.config.authorization_endpoint);
  const params: Record<string, string> = {
    response_type: "code",
    client_id: options.clientId,
    redirect_uri: options.redirectUri,
    scope,
    state: options.state,
    aud: trimSlash(options.fhirBaseUrl),
    code_challenge: options.pkce.challenge,
    code_challenge_method: options.pkce.method,
    ...options.extra,
  };
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return url.toString();
}
