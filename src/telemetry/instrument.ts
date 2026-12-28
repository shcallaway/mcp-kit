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

import { hasText } from "../text.js";
import {
  boundedRoute,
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

/** A function whose real signature is unknown at a patched seam; invoke it with `Reflect.apply`. */
type Callable = (...args: never[]) => unknown;

const isCallable = (value: unknown): value is Callable =>
  typeof value === "function";

/** An object or function (class, module namespace) whose properties are read as unknown. */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  (typeof value === "object" || typeof value === "function") && value !== null;

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  isRecord(value) && isCallable(value.then);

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
  const existing: unknown = Reflect.get(target, PATCHED);
  const marks: Set<unknown> = existing instanceof Set ? existing : new Set();
  Reflect.set(target, PATCHED, marks);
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

const isLevel = (value: string | undefined): value is Level =>
  value !== undefined && Object.hasOwn(SEVERITY, value);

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
    const parsed: unknown = JSON.parse(first);
    if (!isRecord(parsed)) return { body, attributes: {} };
    const { level, message, event, msg, ...rest } = parsed;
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
  const methods: ["log" | Level, Level][] = [
    ["log", "info"],
    ["debug", "debug"],
    ["info", "info"],
    ["warn", "warn"],
    ["error", "error"],
  ];
  for (const [method, fallback] of methods) {
    const original = console[method].bind(console);
    console[method] = (...args: unknown[]) => {
      original(...args);
      try {
        const parsed = parseLine(args);
        const severity = isLevel(parsed.level) ? parsed.level : fallback;
        const attributes: AnyValueMap = {};
        for (const [key, value] of Object.entries(parsed.attributes)) {
          const safe =
            mode === "metadata"
              ? metadataOnly(key, value)
              : redactAttribute(key, value);
          if (safe !== undefined) attributes[key] = safe;
        }
        if (hasText(parsed.event)) attributes.event = parsed.event;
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
      },
    },
    parent,
  );
  return {
    ctx: trace.setSpan(parent, span),
    end(status, error) {
      span.setAttribute("http.response.status_code", status);
      span.setAttribute("http.route", boundedRoute(route, status));
      if (error !== undefined && error !== null) {
        span.recordException(error instanceof Error ? error : asText(error));
        span.setStatus({ code: SpanStatusCode.ERROR });
      } else if (status >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
      span.end();
      recordHttpServer(method, route, status, seconds(start));
    },
  };
}

export function wrapFetchHandler<F extends Callable>(handler: F): F;
export function wrapFetchHandler(handler: Callable): Callable {
  return function (this: unknown, req: Request, ...rest: unknown[]): unknown {
    let call: ServerCall | undefined;
    try {
      call = beginServerCall(req.method, req.url, req.headers);
    } catch {
      // telemetry must never break the request
    }
    if (!call) return Reflect.apply(handler, this, [req, ...rest]);
    const active = call;
    try {
      const out: unknown = context.with(active.ctx, (): unknown =>
        Reflect.apply(handler, this, [req, ...rest]),
      );
      if (isThenable(out)) {
        return out.then(
          (res: unknown) => {
            active.end(statusOf(res) ?? 101);
            return res;
          },
          (error: unknown) => {
            active.end(500, error);
            throw error;
          },
        );
      }
      active.end(statusOf(out) ?? 101);
      return out;
    } catch (error) {
      active.end(500, error);
      throw error;
    }
  };
}

function statusOf(response: unknown): number | undefined {
  if (!isRecord(response)) return undefined;
  return typeof response.status === "number" ? response.status : undefined;
}

/** Wrap Bun.serve's fetch handler (and function routes) for request metrics + server spans. */
export function patchBunServe(): void {
  const bun: unknown = Reflect.get(globalThis, "Bun");
  if (!isRecord(bun)) return;
  const serve = bun.serve;
  if (!isCallable(serve) || !once(bun, "serve")) return;
  bun.serve = (options: unknown): unknown => {
    if (isRecord(options)) {
      const next: Record<string, unknown> = { ...options };
      const fetchHandler = options.fetch;
      if (isCallable(fetchHandler)) next.fetch = wrapFetchHandler(fetchHandler);
      const result: unknown = Reflect.apply(serve, bun, [next]);
      return result;
    }
    const result: unknown = Reflect.apply(serve, bun, [options]);
    return result;
  };
}

/** Node http servers: one span + duration sample per request, via the shared Server prototype. */
export function patchNodeHttpServer(): void {
  const proto = http.Server.prototype;
  if (!once(proto, "emit")) return;
  const emit: unknown = Reflect.get(proto, "emit");
  if (!isCallable(emit)) return;
  const callEmit = (
    self: http.Server,
    event: string | symbol,
    args: unknown[],
  ): boolean => Reflect.apply(emit, self, [event, ...args]) === true;
  proto.emit = function (
    this: http.Server,
    event: string | symbol,
    ...args: unknown[]
  ) {
    if (event !== "request") return callEmit(this, event, args);
    const [req, res] = args;
    if (!isIncomingMessage(req) || !isServerResponse(res))
      return callEmit(this, event, args);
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
    if (!call) return callEmit(this, event, args);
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
    return context.with(active.ctx, () => callEmit(this, event, args));
  };
}

const isIncomingMessage = (value: unknown): value is http.IncomingMessage =>
  isRecord(value) && isRecord(value.headers);

const isServerResponse = (value: unknown): value is http.ServerResponse =>
  isRecord(value) &&
  isCallable(value.once) &&
  typeof value.statusCode === "number";

const isClientRequest = (value: unknown): value is http.ClientRequest =>
  isRecord(value) && isCallable(value.once) && typeof value.method === "string";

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
    const opts = first ?? second;
    if (!isRecord(opts)) return undefined;
    const host = opts.hostname ?? opts.host;
    return typeof host === "string" ? host.replace(/:\d+$/, "") : undefined;
  } catch {
    return undefined;
  }
}

/** node:http / node:https clients (vendor SDKs, axios, node-fetch): latency to response headers + errors. */
export function patchNodeHttpClient(ignoredHosts: string[]): void {
  for (const mod of [http, https] as const) {
    for (const name of ["request", "get"] as const) {
      const original: Callable = mod[name];
      if (!once(mod, name)) continue;
      (mod as Record<string, unknown>)[name] = function (
        this: unknown,
        ...args: unknown[]
      ) {
        const req: unknown = Reflect.apply(original, this, args);
        if (!isClientRequest(req)) return req;
        const host = hostFromArgs(args);
        if (!hasText(host) || ignoredHosts.includes(host)) return req;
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
  if (!isRecord(schemaOrMethod) || !isCallable(schemaOrMethod.safeParse))
    return false;
  try {
    const result: unknown = Reflect.apply(
      schemaOrMethod.safeParse,
      schemaOrMethod,
      [TOOLS_CALL_PROBE],
    );
    return isRecord(result) && result.success === true;
  } catch {
    return false;
  }
}

function toolLabel(request: unknown): string {
  const params = isRecord(request) ? request.params : undefined;
  const raw =
    (isRecord(params) ? params.name : undefined) ??
    (isRecord(request) ? request.name : undefined);
  return typeof raw === "string" && raw !== ""
    ? raw.replace(/[^\w.-]/g, "_").slice(0, 64)
    : "unknown";
}

function wrapToolHandler(handler: Callable): Callable {
  return async function (this: unknown, ...args: unknown[]): Promise<unknown> {
    const name = toolLabel(args[0]);
    const start = performance.now();
    const span: Span = tracer().startSpan(`tools/call ${name}`, {
      kind: SpanKind.INTERNAL,
      attributes: { "mcp.method.name": "tools/call", "gen_ai.tool.name": name },
    });
    let outcome: ToolOutcome = "ok";
    try {
      const result: unknown = await context.with(
        trace.setSpan(context.active(), span),
        (): unknown => Reflect.apply(handler, this, args),
      );
      if (isRecord(result) && result.isError === true) {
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
      const mod: unknown = await import(spec);
      const server = isRecord(mod) ? mod.Server : undefined;
      const proto = isRecord(server) ? server.prototype : undefined;
      if (!isRecord(proto)) continue;
      const original = proto.setRequestHandler;
      if (!isCallable(original) || !once(proto, "setRequestHandler")) continue;
      proto.setRequestHandler = function (
        this: unknown,
        ...args: unknown[]
      ): unknown {
        const last = args.length - 1;
        const handler = args[last];
        if (isCallable(handler) && isToolsCall(args[0]))
          args[last] = wrapToolHandler(handler);
        const result: unknown = Reflect.apply(original, this, args);
        return result;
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
