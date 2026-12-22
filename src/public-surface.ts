/**
 * Opt-in "public surface" gate for servers that sit behind a tailnet sidecar
 * but must keep ONE small public path (a webhook, a JWKS document, a phone
 * ingest endpoint).
 *
 * Env, all optional; off unless PUBLIC_HOSTS is set:
 *   PUBLIC_HOSTS  comma-separated Host names that are reachable from the
 *                 internet, e.g. `mcp.example.com`. An entry
 *                 `*.suffix` matches any subdomain (use it for the Railway
 *                 default `*.up.railway.app` domain). Port and case ignored.
 *   PUBLIC_PATHS  comma-separated paths those hosts may reach: an exact path
 *                 (`/webhook`) or a prefix with a trailing `/*`
 *                 (`/ingest/*`, which also matches `/ingest`).
 *
 * A request whose Host is a listed public host and whose path is not listed
 * gets a bare 404. Requests on any other Host (the tailnet name, Railway's
 * healthcheck.railway.app) pass untouched, so the gate only narrows the
 * public hosts and never needs to know which Host a proxy forwards.
 * PUBLIC_HOSTS set with PUBLIC_PATHS empty closes the public hosts entirely.
 *
 * Block mode (v0.8.0+), the inverse, for an app that keeps most of its public
 * surface (a browser app plus API) but must stop serving one path there:
 *   BLOCKED_HOSTS  hosts (same syntax as PUBLIC_HOSTS) that must not serve
 *                  the blocked paths, e.g. `api.example.com`.
 *   BLOCKED_PATHS  paths those hosts answer with a bare 404: an exact path
 *                  (`/mcp`, which also covers `/mcp/`) or a prefix (`/mcp/*`).
 * Both must be set together (one without the other throws). Every other path
 * on those hosts, and every other host, is untouched. Matching is
 * conservative: the path is percent-decoded, lower-cased and normalised
 * (dot segments, repeated or backslash slashes) before comparing, so
 * `/%6Dcp`, `/MCP`, `/x/../mcp` and `//mcp` are all blocked too.
 * The same middleware applies both modes, so one `app.use` covers either.
 */
import { hasText } from "./text.js";

export interface PublicSurface {
  /** Exact lower-case host names. */
  hosts: ReadonlySet<string>;
  /** Wildcard suffixes including the leading dot, e.g. `.up.railway.app`. */
  hostSuffixes: readonly string[];
  /** Exact paths. */
  paths: ReadonlySet<string>;
  /** Prefixes without the trailing slash, e.g. `/ingest`. */
  pathPrefixes: readonly string[];
}

const splitList = (value: string | undefined): string[] =>
  (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

/** Lower-cases a Host header value and drops the port and a trailing dot. */
export function normalizeHost(host: string | undefined): string {
  if (!hasText(host)) return "";
  let value = host.trim().toLowerCase();
  if (value.startsWith("[")) {
    const end = value.indexOf("]");
    return end === -1 ? value : value.slice(0, end + 1);
  }
  const colon = value.indexOf(":");
  if (colon !== -1) value = value.slice(0, colon);
  return value.endsWith(".") ? value.slice(0, -1) : value;
}

/**
 * Parses PUBLIC_HOSTS / PUBLIC_PATHS. Returns null when PUBLIC_HOSTS is
 * empty (gate off). Throws on a malformed entry so a typo fails the deploy
 * instead of silently opening or closing a path.
 */
export function publicSurfaceFromEnv(
  env: Record<string, string | undefined> = process.env,
): PublicSurface | null {
  const rawHosts = splitList(env.PUBLIC_HOSTS);
  if (rawHosts.length === 0) return null;

  const { hosts, hostSuffixes } = parseHostList("PUBLIC_HOSTS", rawHosts);

  const paths = new Set<string>();
  const pathPrefixes: string[] = [];
  for (const entry of splitList(env.PUBLIC_PATHS)) {
    const prefix = entry.endsWith("/*");
    const path = prefix ? entry.slice(0, -2) : entry;
    if (
      !entry.startsWith("/") ||
      /[?#*\s\\]/.test(path) ||
      path.includes("//") ||
      path.split("/").some((segment) => segment === "." || segment === "..") ||
      (prefix && path === "")
    ) {
      throw new Error(`PUBLIC_PATHS: invalid path "${entry}"`);
    }
    if (prefix) pathPrefixes.push(path);
    else paths.add(path);
  }
  return { hosts, hostSuffixes, paths, pathPrefixes };
}

export interface BlockedSurface {
  hosts: ReadonlySet<string>;
  hostSuffixes: readonly string[];
  /** Exact paths, lower-case, no trailing slash. */
  paths: ReadonlySet<string>;
  /** Prefixes, lower-case, without the trailing slash. */
  pathPrefixes: readonly string[];
}

function parseHostList(
  name: string,
  entries: string[],
): { hosts: Set<string>; hostSuffixes: string[] } {
  const hosts = new Set<string>();
  const hostSuffixes: string[] = [];
  for (const entry of entries) {
    const host = entry.toLowerCase();
    if (host.startsWith("*.")) {
      const suffix = host.slice(1);
      if (!/^\.[a-z0-9.-]+$/.test(suffix) || suffix.includes("..")) {
        throw new Error(`${name}: invalid wildcard entry "${entry}"`);
      }
      hostSuffixes.push(suffix);
    } else if (/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(host)) {
      hosts.add(host);
    } else {
      throw new Error(`${name}: invalid host "${entry}"`);
    }
  }
  return { hosts, hostSuffixes };
}

/**
 * Parses BLOCKED_HOSTS / BLOCKED_PATHS. Returns null when both are empty
 * (block mode off). Throws when only one is set or an entry is malformed, so
 * a typo fails the deploy instead of silently leaving a path open.
 */
export function blockedSurfaceFromEnv(
  env: Record<string, string | undefined> = process.env,
): BlockedSurface | null {
  const rawHosts = splitList(env.BLOCKED_HOSTS);
  const rawPaths = splitList(env.BLOCKED_PATHS);
  if (rawHosts.length === 0 && rawPaths.length === 0) return null;
  if (rawHosts.length === 0 || rawPaths.length === 0) {
    throw new Error("BLOCKED_HOSTS and BLOCKED_PATHS must be set together");
  }
  const { hosts, hostSuffixes } = parseHostList("BLOCKED_HOSTS", rawHosts);

  const { paths, pathPrefixes } = parseBlockedPaths(rawPaths);
  return { hosts, hostSuffixes, paths, pathPrefixes };
}

function isInvalidBlockedPath(entry: string, path: string): boolean {
  return (
    !entry.startsWith("/") ||
    /[?#*\s\\%]/.test(path) ||
    path.includes("//") ||
    path.split("/").some((segment) => segment === "." || segment === "..") ||
    path === "/" ||
    path === ""
  );
}

function parseBlockedPaths(rawPaths: string[]): {
  paths: Set<string>;
  pathPrefixes: string[];
} {
  const paths = new Set<string>();
  const pathPrefixes: string[] = [];
  for (const entry of rawPaths) {
    const prefix = entry.endsWith("/*");
    const path = (prefix ? entry.slice(0, -2) : entry).toLowerCase();
    if (isInvalidBlockedPath(entry, path)) {
      throw new Error(`BLOCKED_PATHS: invalid path "${entry}"`);
    }
    const bare = path.endsWith("/") ? path.slice(0, -1) : path;
    if (prefix) pathPrefixes.push(bare);
    else paths.add(bare);
  }
  return { paths, pathPrefixes };
}

/**
 * Every form a router could resolve a raw request path to: the path as
 * received, percent-decoded (twice, in case of double encoding), lower-cased
 * (Express matches case-insensitively), backslashes read as slashes, repeated
 * slashes collapsed, dot segments resolved, trailing slash dropped. A path
 * that is not valid percent-encoding yields null (blocked outright).
 */
function pathForms(rawPath: string): string[] | null {
  const forms = new Set<string>();
  let current = rawPath;
  for (let round = 0; round < 3; round++) {
    const lowered = current.toLowerCase().replace(/\\/g, "/");
    const stack: string[] = [];
    for (const segment of lowered.split("/")) {
      if (segment === "" || segment === ".") continue;
      if (segment === "..") stack.pop();
      else stack.push(segment);
    }
    forms.add(`/${stack.join("/")}`);
    forms.add(
      lowered.length > 1 && lowered.endsWith("/")
        ? lowered.slice(0, -1)
        : lowered,
    );
    if (!current.includes("%")) return [...forms];
    try {
      current = decodeURIComponent(current);
    } catch {
      return null;
    }
  }
  return [...forms];
}

/** True when the request hits a blocked path on a blocked host. */
export function isRequestBlocked(
  surface: BlockedSurface,
  hostHeader: string | undefined,
  rawPath: string,
): boolean {
  const host = normalizeHost(hostHeader);
  const listed =
    surface.hosts.has(host) ||
    surface.hostSuffixes.some((suffix) => host.endsWith(suffix));
  if (!listed) return false;
  const forms = pathForms(rawPath);
  if (forms === null) return true;
  return forms.some(
    (form) =>
      surface.paths.has(form) ||
      surface.pathPrefixes.some(
        (prefix) => form === prefix || form.startsWith(`${prefix}/`),
      ),
  );
}

function isPublicHost(surface: PublicSurface, host: string): boolean {
  return (
    surface.hosts.has(host) ||
    surface.hostSuffixes.some((suffix) => host.endsWith(suffix))
  );
}

/** Paths a proxy or router could resolve to something other than what was matched. */
function isAmbiguousPath(path: string): boolean {
  return (
    !path.startsWith("/") ||
    path.includes("\\") ||
    path.includes("//") ||
    /%(2e|2f|5c|00)/i.test(path) ||
    path.split("/").some((segment) => segment === "." || segment === "..")
  );
}

/**
 * True when the request may proceed. `rawPath` is the request path without
 * the query string; it is matched as received, never decoded or normalised.
 */
export function isRequestAllowed(
  surface: PublicSurface,
  hostHeader: string | undefined,
  rawPath: string,
): boolean {
  const host = normalizeHost(hostHeader);
  if (!isPublicHost(surface, host)) return true;
  if (isAmbiguousPath(rawPath)) return false;
  if (surface.paths.has(rawPath)) return true;
  return surface.pathPrefixes.some(
    (prefix) => rawPath === prefix || rawPath.startsWith(`${prefix}/`),
  );
}

const pathOf = (url: string): string => {
  const end = url.search(/[?#]/);
  return end === -1 ? url : url.slice(0, end);
};

/** Structural subset of a Hono context; no hono import needed. */
interface HonoLikeContext {
  req: { header(name: string): string | undefined; url: string };
  notFound(): Response | Promise<Response>;
}

/**
 * Hono / bun servers: `app.use("*", publicSurfaceHono())`, registered before
 * every route. No-op when neither PUBLIC_HOSTS nor BLOCKED_HOSTS is set.
 */
export function publicSurfaceHono(
  surface: PublicSurface | null = publicSurfaceFromEnv(),
  blocked: BlockedSurface | null = blockedSurfaceFromEnv(),
) {
  return async (c: HonoLikeContext, next: () => Promise<void>) => {
    if (!surface && !blocked) return next();
    // c.req.url is absolute; take the raw path so "%2f" tricks are not decoded.
    const afterScheme = c.req.url.replace(
      /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i,
      "",
    );
    const host = c.req.header("host");
    const path = pathOf(afterScheme);
    if (surface && !isRequestAllowed(surface, host, path)) return c.notFound();
    if (blocked && isRequestBlocked(blocked, host, path)) return c.notFound();
    return next();
  };
}

/** Structural subset of Node's IncomingMessage / ServerResponse. */
interface NodeLikeRequest {
  headers: { host?: string | string[] | undefined };
  url?: string;
}
interface NodeLikeResponse {
  statusCode: number;
  setHeader(name: string, value: string): unknown;
  end(body?: string): unknown;
}

/**
 * Express / node:http servers: `app.use(publicSurfaceExpress())`, registered
 * before every route (and before body parsers and sessions). No-op when
 * neither PUBLIC_HOSTS nor BLOCKED_HOSTS is set.
 */
export function publicSurfaceExpress(
  surface: PublicSurface | null = publicSurfaceFromEnv(),
  blocked: BlockedSurface | null = blockedSurfaceFromEnv(),
) {
  return (
    req: NodeLikeRequest,
    res: NodeLikeResponse,
    next: (error?: unknown) => void,
  ) => {
    if (!surface && !blocked) {
      next();
      return;
    }
    const host = Array.isArray(req.headers.host)
      ? req.headers.host[0]
      : req.headers.host;
    // req.originalUrl is rewritten by routers; req.url is what node received
    // (mounted middleware sees it stripped, so mount this one at the root).
    const path = pathOf(req.url ?? "/");
    if (
      (surface && !isRequestAllowed(surface, host, path)) ||
      (blocked && isRequestBlocked(blocked, host, path))
    ) {
      res.statusCode = 404;
      res.setHeader("content-type", "text/plain; charset=utf-8");
      res.end("Not Found");
      return;
    }
    next();
  };
}
