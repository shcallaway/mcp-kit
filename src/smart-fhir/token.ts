import { z } from "zod";

import { hasText } from "../text.js";
import { type FetchLike, SmartHttpError, safePath } from "./http.js";
import {
  type ClientKey,
  chooseAlg,
  createClientAssertion,
  type JwsAlg,
} from "./keys.js";
import type { SmartConfiguration, SmartTokenSet } from "./types.js";

const jwtPayloadSchema = z.record(z.string(), z.unknown());

export type ClientAuthMethod =
  | "private_key_jwt"
  | "client_secret_basic"
  | "client_secret_post"
  | "none";

/**
 * How this app authenticates at the token endpoint. Give `key` for
 * `private_key_jwt` (preferred), `clientSecret` as the fallback, neither for
 * a public client.
 */
export interface SmartClient {
  clientId: string;
  key?: ClientKey;
  clientSecret?: string;
  /** Force a method instead of negotiating from server metadata. */
  authMethod?: ClientAuthMethod;
  /** Force a JWS alg (default: server metadata, else RS384/ES384). */
  alg?: JwsAlg;
}

export function chooseAuthMethod(
  client: SmartClient,
  config: SmartConfiguration,
): ClientAuthMethod {
  if (client.authMethod) return client.authMethod;
  const supported = config.token_endpoint_auth_methods_supported;
  const allows = (m: string) => !supported || supported.includes(m);
  if (client.key && allows("private_key_jwt")) return "private_key_jwt";
  if (hasText(client.clientSecret)) {
    if (allows("client_secret_basic")) return "client_secret_basic";
    if (allows("client_secret_post")) return "client_secret_post";
  }
  if (client.key) return "private_key_jwt";
  return "none";
}

function decodeJwtPayload(jwt: string): Record<string, unknown> | null {
  const part = jwt.split(".")[1];
  if (!hasText(part)) return null;
  try {
    const parsed = jwtPayloadSchema.safeParse(
      JSON.parse(Buffer.from(part, "base64url").toString("utf8")),
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const rawTokenResponseSchema = z.object({
  access_token: z.string().optional(),
  token_type: z.string().optional(),
  expires_in: z.union([z.number(), z.string()]).optional(),
  refresh_token: z.string().optional(),
  refresh_token_expires_in: z.union([z.number(), z.string()]).optional(),
  scope: z.string().optional(),
  patient: z.string().optional(),
  encounter: z.string().optional(),
  id_token: z.string().optional(),
  error: z.string().optional(),
});
type RawTokenResponse = z.infer<typeof rawTokenResponseSchema>;

const toNumber = (v: number | string | undefined) =>
  v === undefined || v === "" ? null : Number(v);

/** Refresh-token expiry: the server's value, else null after a rotation, else the previous one. */
function refreshExpiresAt(
  raw: RawTokenResponse,
  previous: SmartTokenSet | null | undefined,
  now: number,
): number | null {
  const refreshIn = toNumber(raw.refresh_token_expires_in);
  if (refreshIn !== null) return now + refreshIn * 1000;
  if (hasText(raw.refresh_token)) return null;
  return previous?.refreshExpiresAt ?? null;
}

/** Fields a response may omit and the previous token set still answers for. */
function carriedOver(
  raw: RawTokenResponse,
  previous: SmartTokenSet | null | undefined,
): Pick<SmartTokenSet, "refreshToken" | "scope" | "patient" | "idToken"> {
  return {
    refreshToken: raw.refresh_token ?? previous?.refreshToken ?? null,
    scope: raw.scope ?? previous?.scope ?? "",
    patient: raw.patient ?? previous?.patient ?? null,
    idToken: raw.id_token ?? previous?.idToken ?? null,
  };
}

/** The `fhirUser` claim of the ID token, else the previous one. */
function fhirUserOf(
  raw: RawTokenResponse,
  previous: SmartTokenSet | null | undefined,
): string | null {
  const claims = hasText(raw.id_token) ? decodeJwtPayload(raw.id_token) : null;
  return (
    (typeof claims?.fhirUser === "string" ? claims.fhirUser : null) ??
    previous?.fhirUser ??
    null
  );
}

const formEncode = (s: string) => encodeURIComponent(s);

/**
 * Normalizes a token response. When a refresh response omits
 * `refresh_token` the previous one stays valid (non-rotating servers and
 * Epic's rolling/indefinite modes), so it is carried over.
 */
export function normalizeTokenResponse(
  raw: RawTokenResponse,
  previous?: SmartTokenSet | null,
  now = Date.now(),
): SmartTokenSet {
  if (!hasText(raw.access_token)) {
    throw new SmartHttpError("Token response has no access_token", 502);
  }
  const expiresIn = toNumber(raw.expires_in);
  return {
    accessToken: raw.access_token,
    tokenType: raw.token_type ?? "Bearer",
    expiresAt: expiresIn !== null ? now + expiresIn * 1000 : null,
    ...carriedOver(raw, previous),
    refreshExpiresAt: refreshExpiresAt(raw, previous, now),
    encounter: raw.encounter ?? null,
    fhirUser: fhirUserOf(raw, previous),
    issuedAt: now,
  };
}

async function tokenRequest(
  config: SmartConfiguration,
  client: SmartClient,
  params: Record<string, string>,
  doFetch: FetchLike,
): Promise<RawTokenResponse> {
  const method = chooseAuthMethod(client, config);
  const body = new URLSearchParams(params);
  const headers: Record<string, string> = {
    "content-type": "application/x-www-form-urlencoded",
    accept: "application/json",
  };
  switch (method) {
    case "private_key_jwt": {
      if (!client.key) throw new Error("private_key_jwt needs a client key");
      body.set("client_id", client.clientId);
      body.set(
        "client_assertion_type",
        "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
      );
      body.set(
        "client_assertion",
        createClientAssertion({
          clientId: client.clientId,
          tokenEndpoint: config.token_endpoint,
          key: client.key,
          alg: client.alg ?? chooseAlg(client.key, config),
        }),
      );
      break;
    }
    case "client_secret_basic": {
      headers.authorization = `Basic ${Buffer.from(
        `${formEncode(client.clientId)}:${formEncode(client.clientSecret ?? "")}`,
      ).toString("base64")}`;
      break;
    }
    case "client_secret_post":
      body.set("client_id", client.clientId);
      body.set("client_secret", client.clientSecret ?? "");
      break;
    case "none":
      body.set("client_id", client.clientId);
      break;
  }
  const res = await doFetch(config.token_endpoint, {
    method: "POST",
    headers,
    body,
  });
  let json: RawTokenResponse = {};
  try {
    const parsed = rawTokenResponseSchema.safeParse(await res.json());
    if (parsed.success) json = parsed.data;
  } catch {
    // non-JSON error page
  }
  if (!res.ok || hasText(json.error)) {
    // Only the OAuth error code: descriptions can echo request values.
    throw new SmartHttpError(
      `Token request to ${safePath(config.token_endpoint)} failed: ${res.status} ${json.error ?? ""}`.trim(),
      res.status,
      json.error,
    );
  }
  return json;
}

/** Authorization-code exchange (with the PKCE verifier). */
export async function exchangeCode(options: {
  config: SmartConfiguration;
  client: SmartClient;
  code: string;
  redirectUri: string;
  codeVerifier: string;
  fetch?: FetchLike;
}): Promise<SmartTokenSet> {
  const raw = await tokenRequest(
    options.config,
    options.client,
    {
      grant_type: "authorization_code",
      code: options.code,
      redirect_uri: options.redirectUri,
      code_verifier: options.codeVerifier,
    },
    options.fetch ?? fetch,
  );
  return normalizeTokenResponse(raw);
}

/**
 * Refresh grant. The caller MUST persist the returned set before using it:
 * servers that rotate (1Life public clients, many others) invalidate the
 * old refresh token on use. Prefer `TokenStore.getAccessToken`, which does
 * this under a row lock.
 */
export async function refreshTokens(options: {
  config: SmartConfiguration;
  client: SmartClient;
  tokens: SmartTokenSet;
  /** Optionally narrow scope. */
  scope?: string;
  fetch?: FetchLike;
}): Promise<SmartTokenSet> {
  if (!hasText(options.tokens.refreshToken)) {
    throw new SmartHttpError("No refresh token; reconnect required", 401);
  }
  const params: Record<string, string> = {
    grant_type: "refresh_token",
    refresh_token: options.tokens.refreshToken,
  };
  if (hasText(options.scope)) params.scope = options.scope;
  const raw = await tokenRequest(
    options.config,
    options.client,
    params,
    options.fetch ?? fetch,
  );
  return normalizeTokenResponse(raw, options.tokens);
}

/** True when the refresh token is gone or past its known expiry. */
export function needsReconnect(tokens: SmartTokenSet, now = Date.now()) {
  return (
    !hasText(tokens.refreshToken) ||
    (tokens.refreshExpiresAt !== null && tokens.refreshExpiresAt <= now)
  );
}

/** Access token is missing, expired or within `skewMs` of expiring. */
export function accessTokenExpired(
  tokens: SmartTokenSet,
  skewMs = 60_000,
  now = Date.now(),
): boolean {
  return tokens.expiresAt !== null && tokens.expiresAt - skewMs <= now;
}
