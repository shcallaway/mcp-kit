export { ConnectionCipher, createSealer } from "./crypto.js";
export {
  createEmailSender,
  type EmailMessage,
  type EmailResult,
  type EmailSenderOptions,
  magicLinkEmail,
  type ResendMagicLinkOptions,
  resendMagicLinkSender,
} from "./email.js";
export {
  isAllowedEmail,
  isConfigured,
  type PortalAuthConfigOptions,
  parseList,
  portalAuthConfigFromEnv,
  sherwoodAuthConfigFromEnv,
} from "./env.js";
export { bearerPat, type GeneratedPat, generatePat, hashPat } from "./pat.js";
export {
  type BlockedSurface,
  blockedSurfaceFromEnv,
  isRequestAllowed,
  isRequestBlocked,
  normalizeHost,
  type PublicSurface,
  publicSurfaceExpress,
  publicSurfaceFromEnv,
  publicSurfaceHono,
} from "./public-surface.js";
export {
  FixedWindowRateLimiter,
  type RateLimitDecision,
  retryAfterSeconds,
} from "./rate-limit.js";
export {
  clientIp,
  fenceUntrusted,
  logInternal,
  secretsEqual,
  sha256Hex,
} from "./security.js";
export type { AuthConfig, SherwoodAuthConfig } from "./types.js";
