// Hosted sign-in portal identity (better-auth): OIDC single sign-on
// (with a configured issuer), Google sign-in and/or Resend magic links, limited
// to an email allowlist, sessions and rate limits in Postgres. better-auth and pg are peer dependencies so each
// server keeps the version (and the DB schema) it already runs.
import { type BetterAuthOptions, betterAuth } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { genericOAuth, magicLink } from "better-auth/plugins";
import type { Pool } from "pg";
import { z } from "zod";

import { hasText } from "./text.js";
import type { AuthConfig, SherwoodAuthConfig } from "./types.js";

export type { AuthConfig, SherwoodAuthConfig } from "./types.js";

/** Legacy provider ID; retained for registered callbacks and existing accounts. */
export const SHERWOOD_PROVIDER_ID = "sherwood";
/** @deprecated Set an explicit issuer. This example is not a live endpoint. */
export const DEFAULT_SHERWOOD_ISSUER = "https://auth.example.com";

/**
 * Mailbox identity: Gmail ignores dots and +tags, so e.xample+tag@gmail.com
 * and example@gmail.com are the same inbox. Other domains are compared
 * case-insensitively only.
 */
export function canonicalEmail(email: string): string {
  const normalized = email.trim().toLowerCase();
  const at = normalized.lastIndexOf("@");
  if (at < 0) return normalized;
  const local = normalized.slice(0, at);
  const domain = normalized.slice(at + 1);
  if (domain !== "gmail.com" && domain !== "googlemail.com") return normalized;
  return `${local.split("+")[0]?.replace(/\./g, "")}@gmail.com`;
}

const claimsSchema = z.record(z.string(), z.unknown());
const userEmailRowSchema = z.object({ email: z.string() });

/** Claims of an id_token whose signature better-auth has already verified. */
function idTokenClaims(idToken: string): Record<string, unknown> | null {
  const payload = idToken.split(".")[1];
  if (!hasText(payload)) return null;
  try {
    const parsed = claimsSchema.safeParse(
      JSON.parse(Buffer.from(payload, "base64url").toString("utf8")),
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Finds the existing user that an OIDC identity belongs to. `addresses` = the id_token
 * `email` plus every entry of its `emails` claim (all of the person's addresses; the auth
 * service sends the canonical address in `email`). Matches exact (case-insensitive) first,
 * then Gmail-canonical. Returns the stored email of the ONE matching user, the lower-cased
 * `email` when no user matches (a new account, still subject to the app's allowlist), or
 * null when several different users match: the app then has split accounts that must be
 * merged first, and signing in to either one could orphan the other's data.
 */
export async function resolveExistingEmail(
  pool: Pool,
  email: string,
  aliases: readonly string[] = [],
): Promise<string | null> {
  const lower = email.trim().toLowerCase();
  const addresses = [lower, ...aliases.map((a) => a.trim().toLowerCase())];
  const result = await pool.query<{ id: string; email: string }>(
    'SELECT id, email FROM "user"',
  );
  const exact = result.rows.filter((row) =>
    addresses.includes(row.email.toLowerCase()),
  );
  const keys = new Set(addresses.map(canonicalEmail));
  const matches = exact.length
    ? exact
    : result.rows.filter((row) => keys.has(canonicalEmail(row.email)));
  const distinct = [...new Map(matches.map((row) => [row.id, row])).values()];
  if (distinct.length > 1) {
    console.error(
      `[oidc-auth] ${distinct.length} existing users match one OIDC identity; merge them before signing in (refusing to pick one).`,
    );
    return null;
  }
  return distinct[0]?.email ?? lower;
}

function sherwoodPlugin(pool: Pool, sherwood: SherwoodAuthConfig) {
  const issuer = (sherwood.issuer ?? process.env.SHERWOOD_AUTH_ISSUER)
    ?.trim()
    .replace(/\/$/, "");
  if (!hasText(issuer))
    throw new Error(
      "Set SHERWOOD_AUTH_ISSUER or pass sherwood.issuer to enable OIDC",
    );
  return genericOAuth({
    config: [
      {
        providerId: SHERWOOD_PROVIDER_ID,
        name: "Single sign-on",
        discoveryUrl: `${issuer}/.well-known/openid-configuration`,
        clientId: sherwood.clientId,
        clientSecret: sherwood.clientSecret,
        // The auth service registers confidential clients as client_secret_basic.
        authentication: "basic",
        scopes: ["openid", "profile", "email"],
        pkce: true,
        requireIdTokenVerification: true,
        overrideUserInfo: false,
        // better-auth verifies the id_token (JWKS, issuer, audience, nonce)
        // before calling this.
        getUserInfo: async (tokens) => {
          const claims = hasText(tokens.idToken)
            ? idTokenClaims(tokens.idToken)
            : null;
          if (!claims || typeof claims.sub !== "string") return null;
          if (
            typeof claims.email !== "string" ||
            claims.email_verified !== true
          )
            return null;
          const aliases = Array.isArray(claims.emails)
            ? claims.emails.filter((e): e is string => typeof e === "string")
            : [];
          const email = await resolveExistingEmail(pool, claims.email, aliases);
          if (!hasText(email)) return null;
          return {
            // better-auth derives the account id from `sub` for OIDC providers
            // (discovery advertises signing algs); without it the callback fails
            // with OAUTH_ACCOUNT_SUBJECT_INVALID / unable_to_get_user_info.
            sub: claims.sub,
            id: claims.sub,
            email,
            emailVerified: true,
            name: typeof claims.name === "string" ? claims.name : claims.email,
            image:
              typeof claims.picture === "string" ? claims.picture : undefined,
          };
        },
      },
    ],
  });
}

export interface PortalAuthConfig extends AuthConfig {
  /** Display name used by better-auth, e.g. "MyAnimeList MCP". */
  appName: string;
}

export interface PortalSession {
  user: {
    id: string;
    email: string;
    name: string;
    [key: string]: unknown;
  };
  session: { id: string; userId: string; [key: string]: unknown };
}

/** The slice of the better-auth instance the servers use. */
export interface PortalAuth {
  handler: (request: Request) => Promise<Response>;
  api: {
    getSession: (context: {
      headers: Headers;
    }) => Promise<PortalSession | null>;
  };
  options: BetterAuthOptions;
}

export function createPortalAuth(
  pool: Pool,
  config: PortalAuthConfig,
): PortalAuth {
  const origin = new URL(config.baseURL).origin;
  const allowed = new Set(
    config.allowedEmails.map((email) => email.trim().toLowerCase()),
  );
  // Empty invitations intentionally allow nobody; '*' explicitly enables signup.
  const isAllowed = (email: string) =>
    allowed.has("*") || allowed.has(email.toLowerCase());
  if (config.secret.length < 32)
    throw new Error("BETTER_AUTH_SECRET must contain at least 32 characters");
  return betterAuth({
    appName: config.appName,
    baseURL: origin,
    basePath: "/auth",
    secret: config.secret,
    database: pool,
    trustedOrigins: [origin],
    socialProviders: config.google ? { google: config.google } : {},
    account: {
      // A verified OIDC identity links to the existing user with the same
      // mailbox (see resolveExistingEmail) instead of creating a new one.
      accountLinking: {
        enabled: true,
        trustedProviders: config.sherwood ? [SHERWOOD_PROVIDER_ID] : [],
        // better-auth also refuses to link when the EXISTING user row has
        // emailVerified=false (default requireLocalEmailVerified: true), which is
        // the case for owner rows seeded from OWNER_EMAIL. That guard protects
        // against password sign-ups squatting an address; portal servers have no
        // password sign-up (only OIDC, Google, magic links), and OIDC only
        // asserts verified, centrally allowlisted emails, so skip it when
        // OIDC is on. Without this the callback ends in
        // /login?error=account_not_linked.
        ...(config.sherwood ? { requireLocalEmailVerified: false } : {}),
      },
    },
    rateLimit: { enabled: true, storage: "database" },
    advanced: {
      useSecureCookies: origin.startsWith("https:"),
      ipAddress: { ipAddressHeaders: ["x-real-ip"] },
    },
    session: { cookieCache: { enabled: false } },
    databaseHooks: {
      user: {
        create: { before: (user) => Promise.resolve(isAllowed(user.email)) },
      },
      session: {
        create: {
          before: async (session) => {
            const result = await pool.query(
              'SELECT email FROM "user" WHERE id = $1',
              [session.userId],
            );
            const row = userEmailRowSchema.safeParse(result.rows[0]);
            return row.success && isAllowed(row.data.email);
          },
        },
      },
    },
    plugins: [
      ...(config.sherwood ? [sherwoodPlugin(pool, config.sherwood)] : []),
      ...(config.sendMagicLink
        ? [
            magicLink({
              expiresIn: 900,
              storeToken: "hashed",
              rateLimit: { window: 60, max: 5 },
              sendMagicLink: async ({ email, url }) => {
                if (isAllowed(email))
                  await config.sendMagicLink?.({ email, url });
              },
            }),
          ]
        : []),
    ],
  });
}

/** Creates/updates better-auth's own tables (additive only). */
export async function migratePortalAuth(auth: PortalAuth): Promise<void> {
  await (await getMigrations(auth.options)).runMigrations();
}
