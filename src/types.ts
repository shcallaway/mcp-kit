/** Inputs for the hosted sign-in portal (better-auth) shared by MCP servers. */
export interface AuthConfig {
  /** Public origin of the server, e.g. https://mcp.example.com */
  baseURL: string;
  /** BETTER_AUTH_SECRET; at least 32 characters. */
  secret: string;
  /** Lower-cased emails allowed to sign in; "*" allows anyone. */
  allowedEmails: string[];
  google?: { clientId: string; clientSecret: string };
  /**
   * OIDC single sign-on (legacy option name). The client
   * must be registered there with redirect URI `<baseURL>/auth/callback/sherwood`.
   */
  sherwood?: SherwoodAuthConfig;
  sendMagicLink?: (message: { email: string; url: string }) => Promise<void>;
}

/** Confidential OIDC client registered with the configured issuer. */
export interface SherwoodAuthConfig {
  clientId: string;
  clientSecret: string;
  /** Required unless SHERWOOD_AUTH_ISSUER is set in the process environment. */
  issuer?: string;
}
