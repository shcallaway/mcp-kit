// Explicit, runtime-agnostic instrumentation. Stock OTel auto-instrumentation
// (NODE_OPTIONS=--require) does nothing on Bun, so everything here patches the
// few seams all our servers share: console, inbound HTTP (Bun.serve and
// node:http), outbound HTTP (fetch and node:http/https), and the MCP SDK's
// tools/call handler. Nothing here reads request or response bodies.
import http from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { inspect } from "node:util";

import {
  type Context,
  context,
  type Meter,
  propagation,
  type Span,
  SpanKind,
  SpanStatusCode,
  trace,
} from "@opentelemetry/api";
import {
  type AnyValueMap,
  logs,
  SeverityNumber,
} from "@opentelemetry/api-logs";

import {
  recordHttpServer,
  recordToolCall,
  recordVendorCall,
  type ToolOutcome,
} from "./metrics.js";
import {
  metadataOnly,
  redactAttribute,
  redactString,
  routeOf,
} from "./redact.js";

const TRACER = "@shcallaway/mcp-kit";
const SKIP_PATHS = new Set([
  "/health",
  "/healthz",
  "/ready",
  "/readyz",
  "/livez",
  "/favicon.ico",
]);
const PATCHED = Symbol.for("shcallaway.mcp-kit.telemetry.patched");

// oxlint-disable-next-line typescript/no-explicit-any -- patched seams take arbitrary user functions
type AnyFn = (...args: any[]) => any;

/** Text for a log field or exception: strings as-is, objects inspected (never "[object Object]"). */
function asText(value: unknown): string {
  if (typeof value === "string") return value;
  if (
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint"
  ) {
    return String(value);
  }
  return inspect(value, { depth: 3 });
}

function tracer() {
  return trace.getTracer(TRACER);
}

function seconds(start: number): number {
  return (performance.now() - start) / 1000;
}

function once<T extends object>(target: T, key: string): boolean {
  const holder = target as Record<symbol, Set<string> | undefined>;
  const marks = holder[PATCHED] ?? new Set<string>();
  holder[PATCHED] = marks;
  if (marks.has(key)) return false;
  marks.add(key);
  return true;
}

// ---------------------------------------------------------------- logs

export type LogMode = "full" | "metadata" | "off";

const SEVERITY = {
  debug: SeverityNumber.DEBUG,
  info: SeverityNumber.INFO,
  warn: SeverityNumber.WARN,
  error: SeverityNumber.ERROR,
} as const;
type Level = keyof typeof SEVERITY;

function parseLine(args: unknown[]): {
  body: string;
  level?: string | undefined;
  event?: string | undefined;
  attributes: Record<string, unknown>;
} {
  const body = args
    .map((arg) => (typeof arg === "string" ? arg : inspect(arg, { depth: 3 })))
    .join(" ");
  const first = args[0];
  if (args.length !== 1 || typeof first !== "string" || !first.startsWith("{"))
    return { body, attributes: {} };
  try {
    const { level, message, event, msg, ...rest } = JSON.parse(first) as Record<
      string,
      unknown
    >;
    return {
      body: asText(message ?? msg ?? event ?? body),
      level: typeof level === "string" ? level : undefined,
      event: event === undefined ? undefined : asText(event),
      attributes: rest,
    };
  } catch {
    return { body, attributes: {} };
  }
}

/** Mirror console.* to the OTLP logs pipeline (the original output is untouched). */
export function mirrorConsole(logger: string, mode: LogMode): void {
  if (mode === "off" || !once(console, "console")) return;
  const otelLogger = logs.getLogger(logger);
  const methods: Record<"log" | Level, Level> = {
    log: "info",
    debug: "debug",
    info: "info",
    warn: "warn",
    error: "error",
  };
  for (const [method, fallback] of Object.entries(methods) as [
    "log" | Level,
    Level,
  ][]) {
    const original = console[method].bind(console);
    console[method] = (...args: unknown[]) => {
      original(...args);
      try {
        const parsed = parseLine(args);
        const severity =
          parsed.level && parsed.level in SEVERITY
            ? (parsed.level as Level)
            : fallback;
        const attributes: AnyValueMap = {};
        for (const [key, value] of Object.entries(parsed.attributes)) {
          const safe =
            mode === "metadata"
              ? metadataOnly(key, value)
              : redactAttribute(key, value);
          if (safe !== undefined) attributes[key] = safe;
        }
        if (parsed.event) attributes.event = parsed.event;
        const body =
          mode === "metadata"
            ? (parsed.event ?? "log")
            : redactString(parsed.body);
        otelLogger.emit({
          body,
          attributes,
          severityNumber: SEVERITY[severity],
          severityText: severity.toUpperCase(),
        });
      } catch {
        // telemetry must never break the app's own logging
      }
    };
  }
}

// ---------------------------------------------------------------- inbound HTTP

const headerGetter = {
  get: (carrier: Headers, key: string) => carrier.get(key) ?? undefined,
  keys: (carrier: Headers) => [...carrier.keys()],
};

function pathOf(url: string): string {
  try {
    return url.startsWith("/")
      ? (url.split("?")[0] ?? "/")
      : new URL(url).pathname;
  } catch {
    return "/";
  }
}

interface ServerCall {
  ctx: Context;
  end: (status: number, error?: unknown) => void;
}

function beginServerCall(
  method: string,
  rawUrl: string,
  headers: Headers,
): ServerCall | undefined {
  const path = pathOf(rawUrl);
  if (SKIP_PATHS.has(path)) return undefined;
  const route = routeOf(path);
  const start = performance.now();
  const parent = propagation.extract(context.active(), headers, headerGetter);
  const span = tracer().startSpan(
    `${method} ${route}`,
    {
      kind: SpanKind.SERVER,
      attributes: {
        "http.request.method": method,
        "http.route": route,
        "url.path": route,
      },
    },
    parent,
  );
  return {
    ctx: trace.setSpan(parent, span),
    end(status, error) {
      span.setAttribute("http.response.status_code", status);
      if (error) {
        span.recordException(error instanceof Error ? error : asText(error));
        span.setStatus({ code: SpanStatusCode.ERROR });
      } else if (status >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
      span.end();
      recordHttpServer(method, route, status, seconds(start));
    },
  };
}

export function wrapFetchHandler<F extends AnyFn>(handler: F): F {
  const wrapped = function (this: unknown, req: Request, ...rest: unknown[]) {
    let call: ServerCall | undefined;
    try {
      call = beginServerCall(req.method, req.url, req.headers);
    } catch {
      // telemetry must never break the request
    }
    if (!call) return handler.call(this, req, ...rest);
    const active = call;
    try {
      const out = context.with(active.ctx, () =>
        handler.call(this, req, ...rest),
      );
      if (out && typeof out.then === "function") {
        return out.then(
          (res: Response | undefined) => {
            active.end(res?.status ?? 101);
            return res;
          },
          (error: unknown) => {
            active.end(500, error);
            throw error;
          },
        );
      }
      active.end(out?.status ?? 101);
      return out;
    } catch (error) {
      active.end(500, error);
      throw error;
    }
  };
  return wrapped as unknown as F;
}

/** Wrap Bun.serve's fetch handler (and function routes) for request metrics + server spans. */
export function patchBunServe(): void {
  const bun = (globalThis as { Bun?: { serve: AnyFn } }).Bun;
  if (!bun?.serve || !once(bun, "serve")) return;
  const original = bun.serve.bind(bun);
  bun.serve = (options: Record<string, unknown> | null | undefined) => {
    if (
      options !== null &&
      options !== undefined &&
      typeof options === "object"
    ) {
      const next: Record<string, unknown> = { ...options };
      if (typeof options.fetch === "function")
        next.fetch = wrapFetchHandler(options.fetch as AnyFn);
      return original(next);
    }
    return original(options);
  };
}

/** Node http servers: one span + duration sample per request, via the shared Server prototype. */
export function patchNodeHttpServer(): void {
  const proto = http.Server.prototype;
  if (!once(proto, "emit")) return;
  // oxlint-disable-next-line typescript/unbound-method -- only ever invoked as original.call(this, ...), never detached
  const original = proto.emit;
  proto.emit = function (
    this: http.Server,
    event: string | symbol,
    ...args: unknown[]
  ) {
    if (event !== "request") return original.call(this, event, ...args);
    const [req, res] = args as [http.IncomingMessage, http.ServerResponse];
    let call: ServerCall | undefined;
    try {
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (typeof value === "string") headers.set(key, value);
      }
      call = beginServerCall(req.method ?? "GET", req.url ?? "/", headers);
    } catch {
      // telemetry must never break the request
    }
    if (!call) return original.call(this, event, ...args);
    const active = call;
    let ended = false;
    const finish = (aborted: boolean) => {
      if (ended) return;
      ended = true;
      active.end(aborted && !res.writableFinished ? 499 : res.statusCode);
    };
    res.once("finish", () => {
      finish(false);
    });
    res.once("close", () => {
      finish(true);
    });
    return context.with(active.ctx, () => original.call(this, event, ...args));
  } as typeof proto.emit;
}

// ---------------------------------------------------------------- outbound HTTP

const PROPAGATE_SUFFIXES = (
  process.env.MCPKIT_OTEL_PROPAGATE_HOSTS ?? ".railway.internal,.ts.net"
)
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

function propagates(host: string): boolean {
  return PROPAGATE_SUFFIXES.some(
    (suffix) => host === suffix.replace(/^\./, "") || host.endsWith(suffix),
  );
}

/** Host and upper-case method of a fetch call, or undefined when the URL does not parse. */
function fetchTarget(
  input: string | URL | Request,
  init: RequestInit | undefined,
): { host: string; method: string } | undefined {
  try {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = (
      init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    return { host: url.hostname, method };
  } catch {
    return undefined;
  }
}

/** Outbound fetch: vendor latency/error metrics, a client span, and traceparent only to configured hosts. */
export function patchFetch(ignoredHosts: string[]): void {
  const original = globalThis.fetch;
  if (typeof original !== "function" || !once(globalThis, "fetch")) return;
  const wrapped = async function (
    this: unknown,
    input: string | URL | Request,
    init?: RequestInit,
  ) {
    const target = fetchTarget(input, init);
    if (target === undefined || ignoredHosts.includes(target.host))
      return original.call(this, input, init);
    const { host, method } = target;
    const start = performance.now();
    const span = tracer().startSpan(`${method} ${host}`, {
      kind: SpanKind.CLIENT,
      attributes: { "http.request.method": method, "server.address": host },
    });
    const ctx = trace.setSpan(context.active(), span);
    let nextInput = input;
    let nextInit = init;
    if (propagates(host)) {
      const headers = new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : undefined),
      );
      propagation.inject(ctx, headers, {
        set: (carrier: Headers, key: string, value: string) => {
          carrier.set(key, value);
        },
      });
      if (init || !(input instanceof Request)) nextInit = { ...init, headers };
      else nextInput = new Request(input, { headers });
    }
    try {
      const res = await context.with(ctx, () =>
        original.call(this, nextInput, nextInit),
      );
      span.setAttribute("http.response.status_code", res.status);
      if (res.status >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
      recordVendorCall(host, method, res.status, seconds(start));
      return res;
    } catch (error) {
      span.recordException(error instanceof Error ? error : asText(error));
      span.setStatus({ code: SpanStatusCode.ERROR });
      recordVendorCall(host, method, undefined, seconds(start));
      throw error;
    } finally {
      span.end();
    }
  };
  globalThis.fetch = Object.assign(wrapped, original);
}

function hostFromArgs(args: unknown[]): string | undefined {
  const [first, second] = args;
  try {
    if (typeof first === "string") return new URL(first).hostname;
    if (first instanceof URL) return first.hostname;
    const opts = (first ?? second) as
      | { hostname?: string; host?: string }
      | undefined;
    return (opts?.hostname ?? opts?.host)?.replace(/:\d+$/, "");
  } catch {
    return undefined;
  }
}

/** node:http / node:https clients (vendor SDKs, axios, node-fetch): latency to response headers + errors. */
export function patchNodeHttpClient(ignoredHosts: string[]): void {
  for (const mod of [http, https] as const) {
    for (const name of ["request", "get"] as const) {
      const original = mod[name] as AnyFn;
      if (!once(mod, name)) continue;
      (mod as Record<string, unknown>)[name] = function (
        this: unknown,
        ...args: unknown[]
      ) {
        const req = original.apply(this, args) as http.ClientRequest;
        const host = hostFromArgs(args);
        if (!host || ignoredHosts.includes(host)) return req;
        const start = performance.now();
        let done = false;
        req.once("response", (res: http.IncomingMessage) => {
          if (done) return;
          done = true;
          recordVendorCall(
            host,
            req.method,
            res.statusCode ?? 0,
            seconds(start),
          );
        });
        req.once("error", () => {
          if (done) return;
          done = true;
          recordVendorCall(host, req.method, undefined, seconds(start));
        });
        return req;
      };
    }
  }
  syncBuiltinESMExports();
}

// ---------------------------------------------------------------- MCP tools

const TOOLS_CALL_PROBE = { method: "tools/call", params: { name: "probe" } };

function isToolsCall(schemaOrMethod: unknown): boolean {
  if (schemaOrMethod === "tools/call") return true;
  const schema = schemaOrMethod as { safeParse?: AnyFn } | undefined;
  if (typeof schema?.safeParse !== "function") return false;
  try {
    return schema.safeParse(TOOLS_CALL_PROBE).success === true;
  } catch {
    return false;
  }
}

function toolLabel(request: unknown): string {
  const r = request as
    | { params?: { name?: unknown }; name?: unknown }
    | undefined;
  const raw = r?.params?.name ?? r?.name;
  return typeof raw === "string" && raw
    ? raw.replace(/[^\w.-]/g, "_").slice(0, 64)
    : "unknown";
}

function wrapToolHandler(handler: AnyFn): AnyFn {
  return async function (this: unknown, ...args: unknown[]) {
    const name = toolLabel(args[0]);
    const start = performance.now();
    const span: Span = tracer().startSpan(`tools/call ${name}`, {
      kind: SpanKind.INTERNAL,
      attributes: { "mcp.method.name": "tools/call", "gen_ai.tool.name": name },
    });
    let outcome: ToolOutcome = "ok";
    try {
      const result = await context.with(
        trace.setSpan(context.active(), span),
        () => handler.apply(this, args),
      );
      if ((result as { isError?: boolean } | undefined)?.isError) {
        outcome = "error";
        span.setStatus({ code: SpanStatusCode.ERROR });
      }
      return result;
    } catch (error) {
      outcome = "exception";
      span.recordException(error instanceof Error ? error : asText(error));
      span.setStatus({ code: SpanStatusCode.ERROR });
      throw error;
    } finally {
      span.setAttribute("mcp.tool.outcome", outcome);
      span.end();
      recordToolCall(name, outcome, seconds(start));
    }
  };
}

/**
 * Wrap the tools/call handler of the MCP SDK's low-level Server. McpServer
 * registers its tools through this one method, so patching it covers every
 * server on the 1.x SDK and the 2.x server package without touching tool code.
 */
export async function patchMcpSdk(): Promise<string[]> {
  const patched: string[] = [];
  for (const spec of [
    "@modelcontextprotocol/sdk/server/index.js",
    "@modelcontextprotocol/server",
  ]) {
    try {
      const mod = (await import(spec)) as {
        Server?: { prototype?: Record<string, AnyFn> };
      };
      const proto = mod.Server?.prototype;
      if (!proto?.setRequestHandler || !once(proto, "setRequestHandler"))
        continue;
      const original = proto.setRequestHandler;
      proto.setRequestHandler = function (this: unknown, ...args: unknown[]) {
        const last = args.length - 1;
        if (typeof args[last] === "function" && isToolsCall(args[0]))
          args[last] = wrapToolHandler(args[last] as AnyFn);
        return original.apply(this, args);
      };
      patched.push(spec);
    } catch {
      // SDK not installed in this service, or a layout we do not know: skip
    }
  }
  return patched;
}

// ---------------------------------------------------------------- runtime

/** process.* and event-loop gauges, observed once per metric export. */
export function registerRuntimeMetrics(meter: Meter): () => void {
  let lagMax = 0;
  let expected = performance.now() + 250;
  const timer = setInterval(() => {
    const now = performance.now();
    lagMax = Math.max(lagMax, now - expected);
    expected = now + 250;
  }, 250);
  timer.unref();
  meter
    .createObservableGauge("process.memory.usage", {
      unit: "By",
      description: "Resident set size",
    })
    .addCallback((r) => {
      r.observe(process.memoryUsage().rss);
    });
  meter
    .createObservableGauge("process.runtime.heap.used", {
      unit: "By",
      description: "JS heap in use",
    })
    .addCallback((r) => {
      r.observe(process.memoryUsage().heapUsed);
    });
  meter
    .createObservableGauge("process.uptime", {
      unit: "s",
      description: "Process uptime",
    })
    .addCallback((r) => {
      r.observe(process.uptime());
    });
  meter
    .createObservableCounter("process.cpu.time", {
      unit: "s",
      description: "CPU time by mode",
    })
    .addCallback((r) => {
      const usage = process.cpuUsage();
      r.observe(usage.user / 1e6, { "cpu.mode": "user" });
      r.observe(usage.system / 1e6, { "cpu.mode": "system" });
    });
  meter
    .createObservableGauge("process.event_loop.lag", {
      unit: "s",
      description: "Worst event-loop delay since the last export",
    })
    .addCallback((r) => {
      r.observe(lagMax / 1000);
      lagMax = 0;
    });
  return () => {
    clearInterval(timer);
  };
}
