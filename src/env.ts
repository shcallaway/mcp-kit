import { resendMagicLinkSender } from "./email.js";
import { hasText } from "./text.js";
import type { AuthConfig, SherwoodAuthConfig } from "./types.js";

type Env = Record<string, string | undefined>;

/** False for unset values and obvious placeholders (PLACEHOLDER_*, etc.). */
export const isConfigured = (value?: string): value is string =>
  hasText(value) && !/placeholder|replace_me|your_/i.test(value);

/** Comma-separated env list, trimmed, empties dropped. */
export const parseList = (value?: string): string[] =>
  (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

/** True when `email` is on the allowlist (or the list contains "*"). */
export function isAllowedEmail(allowed: string[], email: string): boolean {
  const normalized = new Set(allowed.map((entry) => entry.toLowerCase()));
  return normalized.has("*") || normalized.has(email.toLowerCase());
}

export interface PortalAuthConfigOptions {
  baseURL: string;
  secret: string;
  ownerEmail: string;
  /** Sign-in email copy used when RESEND_API_KEY + AUTH_EMAIL_FROM are set. */
  magicLinkEmail: { subject: string; text: (url: string) => string };
  env?: Env;
}

/**
 * Builds the portal AuthConfig from the standard env vars:
 * ALLOWED_EMAILS (+ the owner), GOOGLE_CLIENT_ID/SECRET (placeholders count
 * as unset), SHERWOOD_AUTH_CLIENT_ID/SECRET and SHERWOOD_AUTH_ISSUER
 * for OIDC single sign-on, and RESEND_API_KEY + AUTH_EMAIL_FROM for magic links.
 */
export function portalAuthConfigFromEnv(
  options: PortalAuthConfigOptions,
): AuthConfig {
  const env = options.env ?? process.env;
  const config: AuthConfig = {
    baseURL: options.baseURL,
    secret: options.secret,
    allowedEmails: [
      ...parseList(env.ALLOWED_EMAILS),
      options.ownerEmail.toLowerCase(),
    ],
  };
  if (
    isConfigured(env.GOOGLE_CLIENT_ID) &&
    isConfigured(env.GOOGLE_CLIENT_SECRET)
  ) {
    config.google = {
      clientId: env.GOOGLE_CLIENT_ID,
      clientSecret: env.GOOGLE_CLIENT_SECRET,
    };
  }
  const sherwood = sherwoodAuthConfigFromEnv(env);
  if (sherwood) config.sherwood = sherwood;
  if (isConfigured(env.RESEND_API_KEY) && hasText(env.AUTH_EMAIL_FROM)) {
    config.sendMagicLink = resendMagicLinkSender({
      apiKey: env.RESEND_API_KEY,
      from: env.AUTH_EMAIL_FROM,
      ...options.magicLinkEmail,
    });
  }
  return config;
}

/**
 * SHERWOOD_AUTH_CLIENT_ID + SHERWOOD_AUTH_CLIENT_SECRET (placeholders count as
 * unset; the secret must be at least 32 characters). Set SHERWOOD_AUTH_ISSUER
 * to the OIDC issuer URL before initializing the portal.
 */
export function sherwoodAuthConfigFromEnv(
  env: Env = process.env,
): SherwoodAuthConfig | undefined {
  const clientId = env.SHERWOOD_AUTH_CLIENT_ID;
  const clientSecret = env.SHERWOOD_AUTH_CLIENT_SECRET;
  if (!isConfigured(clientId) || !isConfigured(clientSecret)) return undefined;
  if (clientSecret.length < 32) return undefined;
  return {
    clientId,
    clientSecret,
    ...(hasText(env.SHERWOOD_AUTH_ISSUER)
      ? { issuer: env.SHERWOOD_AUTH_ISSUER }
      : {}),
  };
}
