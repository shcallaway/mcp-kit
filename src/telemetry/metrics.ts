// Instruments are created on the global (no-op until init) meter provider, so
// every helper here is safe to call whether or not telemetry is enabled.
import {
  type Attributes,
  type Counter,
  type Histogram,
  metrics,
  type ObservableGauge,
} from "@opentelemetry/api";

const METER = "@shcallaway/mcp-kit";
const SECONDS = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60,
];

interface Instruments {
  toolCalls: Counter;
  toolDuration: Histogram;
  httpServerDuration: Histogram;
  vendorDuration: Histogram;
  vendorErrors: Counter;
  authRejections: Counter;
  jobRuns: Counter;
  jobLastSuccess: ObservableGauge;
}

const lastSuccess = new Map<string, number>();
let cached: Instruments | undefined;
let cachedProvider: unknown;

function instruments(): Instruments {
  const provider = metrics.getMeterProvider();
  if (cached && cachedProvider === provider) return cached;
  const meter = metrics.getMeter(METER);
  const jobLastSuccess = meter.createObservableGauge(
    "job.last_success_timestamp",
    {
      unit: "s",
      description:
        "Unix time of the last successful run of a background job (sync worker, cron)",
    },
  );
  jobLastSuccess.addCallback((result) => {
    for (const [job, at] of lastSuccess) result.observe(at, { job });
  });
  cached = {
    toolCalls: meter.createCounter("mcp.tool.calls", {
      description: "MCP tool calls by tool and outcome",
    }),
    toolDuration: meter.createHistogram("mcp.tool.duration", {
      unit: "s",
      description: "MCP tool call duration",
      advice: { explicitBucketBoundaries: SECONDS },
    }),
    httpServerDuration: meter.createHistogram("http.server.request.duration", {
      unit: "s",
      description: "Inbound HTTP request duration",
      advice: { explicitBucketBoundaries: SECONDS },
    }),
    vendorDuration: meter.createHistogram("vendor.http.duration", {
      unit: "s",
      description:
        "Outbound call to an upstream vendor: time to response headers",
      advice: { explicitBucketBoundaries: SECONDS },
    }),
    vendorErrors: meter.createCounter("vendor.http.errors", {
      description:
        "Outbound calls that failed or returned 4xx/5xx (a 401 streak means an expired credential)",
    }),
    authRejections: meter.createCounter("auth.rejections", {
      description: "Rejected authentication attempts by reason",
    }),
    jobRuns: meter.createCounter("job.runs", {
      description: "Background job runs by outcome",
    }),
    jobLastSuccess,
  };
  cachedProvider = provider;
  return cached;
}

export type ToolOutcome = "ok" | "error" | "exception";

/** One MCP tool call. `tool` is the tool NAME only; arguments and results are never recorded. */
export function recordToolCall(
  tool: string,
  outcome: ToolOutcome,
  seconds: number,
): void {
  const attrs: Attributes = { "mcp.tool.name": tool, outcome };
  const i = instruments();
  i.toolCalls.add(1, attrs);
  i.toolDuration.record(seconds, attrs);
}

/** Most distinct route values one process will emit; later new ones collapse to "other". */
const MAX_ROUTES = 64;
const seenRoutes = new Set<string>();

/**
 * Bounded `http.route` label: a request nothing handled (404/405: scanner
 * paths) is the constant "unmatched", never its path; any other route is kept
 * only while fewer than MAX_ROUTES distinct values exist (catch-all handlers
 * that answer 401/200 for arbitrary paths cannot grow the series count).
 */
export function boundedRoute(route: string, status: number): string {
  if (status === 404 || status === 405) return "unmatched";
  if (seenRoutes.has(route)) return route;
  if (seenRoutes.size >= MAX_ROUTES) return "other";
  seenRoutes.add(route);
  return route;
}

export function recordHttpServer(
  method: string,
  route: string,
  status: number,
  seconds: number,
): void {
  instruments().httpServerDuration.record(seconds, {
    "http.request.method": method,
    "http.route": boundedRoute(route, status),
    "http.response.status_code": status,
  });
}

/** An outbound vendor call. `status` is undefined when the request itself failed (network error, timeout). */
export function recordVendorCall(
  host: string,
  method: string,
  status: number | undefined,
  seconds: number,
): void {
  const i = instruments();
  const attrs: Attributes = {
    "server.address": host,
    "http.request.method": method,
    ...(status === undefined
      ? { "error.type": "network" }
      : { "http.response.status_code": status }),
  };
  i.vendorDuration.record(seconds, attrs);
  if (status === undefined || status >= 400) i.vendorErrors.add(1, attrs);
}

export function recordAuthRejection(reason: string): void {
  instruments().authRejections.add(1, { reason });
}

/** Call at the end of every successful run of a sync worker or cron: alerts fire when the timestamp goes stale. */
export function recordJobSuccess(job: string): void {
  lastSuccess.set(job, Date.now() / 1000);
  instruments().jobRuns.add(1, { job, outcome: "ok" });
}

export function recordJobFailure(job: string): void {
  instruments().jobRuns.add(1, { job, outcome: "error" });
}

/** Wrap a job body: records success or failure and rethrows. */
export async function trackJob<T>(
  job: string,
  fn: () => Promise<T>,
): Promise<T> {
  try {
    const result = await fn();
    recordJobSuccess(job);
    return result;
  } catch (error) {
    recordJobFailure(job);
    throw error;
  }
}

export function ensureInstruments(): void {
  instruments();
}
