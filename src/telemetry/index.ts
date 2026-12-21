// Opt-in OpenTelemetry for self-hosted services (logs, metrics,
// traces) that works on Bun AND Node.
//
//   bun --preload @shcallaway/mcp-kit/telemetry/register src/index.ts
//   node --import @shcallaway/mcp-kit/telemetry/register dist/http.js
//
// Everything is a no-op unless an OTLP endpoint is configured through the
// standard OTEL_EXPORTER_OTLP_ENDPOINT (or per-signal) variables, so a service
// can ship the preload long before a backend exists. Never exported: request
// or response bodies, tool arguments or results, query strings, secrets
// (scrubbed before export). Health/finance/messaging servers set
// MCPKIT_OTEL_LOG_MODE=metadata so even log lines carry event names only.
import {
  context,
  DiagConsoleLogger,
  DiagLogLevel,
  diag,
  metrics,
  propagation,
  trace,
} from "@opentelemetry/api";

import {
  type LogMode,
  mirrorConsole,
  patchBunServe,
  patchFetch,
  patchMcpSdk,
  patchNodeHttpClient,
  patchNodeHttpServer,
  registerRuntimeMetrics,
  wrapFetchHandler,
} from "./instrument.js";
import { ensureInstruments } from "./metrics.js";
import {
  exporterHosts,
  isTelemetryEnabled,
  resourceAttributes,
  signalEnabled,
} from "./resource.js";

export {
  recordAuthRejection,
  recordHttpServer,
  recordJobFailure,
  recordJobSuccess,
  recordToolCall,
  recordVendorCall,
  trackJob,
} from "./metrics.js";
export { redactString } from "./redact.js";
export { isTelemetryEnabled, resourceAttributes } from "./resource.js";
export { wrapFetchHandler };

export interface TelemetryOptions {
  /** Used for service.name only when Railway variables and OTEL_SERVICE_NAME are absent. */
  serviceName?: string;
  /** full (default), metadata (event names + numeric fields only) or off. Env: MCPKIT_OTEL_LOG_MODE. */
  logMode?: LogMode;
  /** Metric export interval in ms. Env: OTEL_METRIC_EXPORT_INTERVAL. Default 60000. */
  metricIntervalMs?: number;
}

/** Structured logger: one JSON line on console (mirrored to OTLP when enabled). */
export const logger = {
  debug: (event: string, fields?: Record<string, unknown>) => {
    emit("debug", event, fields);
  },
  info: (event: string, fields?: Record<string, unknown>) => {
    emit("info", event, fields);
  },
  warn: (event: string, fields?: Record<string, unknown>) => {
    emit("warn", event, fields);
  },
  error: (event: string, fields?: Record<string, unknown>) => {
    emit("error", event, fields);
  },
};

function emit(
  level: "debug" | "info" | "warn" | "error",
  event: string,
  fields?: Record<string, unknown>,
): void {
  console[level](
    JSON.stringify({ ts: new Date().toISOString(), level, event, ...fields }),
  );
}

type Shutdown = () => Promise<void>;
let started: Promise<Shutdown | undefined> | undefined;
let shutdown: Shutdown | undefined;

function logModeFromEnv(): LogMode {
  const raw = process.env.MCPKIT_OTEL_LOG_MODE;
  return raw === "metadata" || raw === "off" || raw === "full" ? raw : "full";
}

/** Flush and stop all exporters (called on SIGTERM; safe to call when disabled). */
export async function shutdownTelemetry(): Promise<void> {
  await shutdown?.();
}

export function initTelemetry(
  options: TelemetryOptions = {},
): Promise<boolean> {
  started ??= start(options);
  return started.then((s) => s !== undefined);
}

async function start(options: TelemetryOptions): Promise<Shutdown | undefined> {
  if (!isTelemetryEnabled()) return undefined;
  if (process.env.OTEL_LOG_LEVEL === "debug")
    diag.setLogger(new DiagConsoleLogger(), DiagLogLevel.DEBUG);

  const [
    {
      resourceFromAttributes,
      detectResources,
      resourceAttributesEnvDetector,
      serviceNameEnvDetector,
    },
    core,
    ctxHooks,
  ] = await Promise.all([
    import("@opentelemetry/resources"),
    import("@opentelemetry/core"),
    import("@opentelemetry/context-async-hooks"),
  ]);
  const resource = resourceFromAttributes(
    resourceAttributes(process.env, options.serviceName),
  ).merge(
    detectResources({
      detectors: [resourceAttributesEnvDetector, serviceNameEnvDetector],
    }),
  );
  const closers: Shutdown[] = [];

  context.setGlobalContextManager(
    new ctxHooks.AsyncLocalStorageContextManager().enable(),
  );
  propagation.setGlobalPropagator(new core.W3CTraceContextPropagator());

  if (signalEnabled("traces")) {
    const [{ TracerProvider, BatchSpanProcessor }, { OTLPTraceExporter }] =
      await Promise.all([
        import("@opentelemetry/sdk-trace"),
        import("@opentelemetry/exporter-trace-otlp-proto"),
      ]);
    const provider = new TracerProvider({
      resource,
      spanProcessors: [
        new BatchSpanProcessor({ exporter: new OTLPTraceExporter() }),
      ],
    });
    trace.setGlobalTracerProvider(provider);
    closers.push(() => provider.shutdown());
  }

  let stopRuntime: (() => void) | undefined;
  if (signalEnabled("metrics")) {
    const [
      { MeterProvider, PeriodicExportingMetricReader },
      { OTLPMetricExporter },
    ] = await Promise.all([
      import("@opentelemetry/sdk-metrics"),
      import("@opentelemetry/exporter-metrics-otlp-proto"),
    ]);
    const interval =
      options.metricIntervalMs ??
      (Number(process.env.OTEL_METRIC_EXPORT_INTERVAL) || 60_000);
    const provider = new MeterProvider({
      resource,
      readers: [
        new PeriodicExportingMetricReader({
          exporter: new OTLPMetricExporter(),
          exportIntervalMillis: interval,
        }),
      ],
    });
    metrics.setGlobalMeterProvider(provider);
    stopRuntime = registerRuntimeMetrics(
      provider.getMeter("@shcallaway/mcp-kit"),
    );
    ensureInstruments();
    closers.push(() => provider.shutdown());
  }

  const logMode = options.logMode ?? logModeFromEnv();
  if (signalEnabled("logs") && logMode !== "off") {
    const [
      { LoggerProvider, BatchLogRecordProcessor },
      { OTLPLogExporter },
      { logs },
    ] = await Promise.all([
      import("@opentelemetry/sdk-logs"),
      import("@opentelemetry/exporter-logs-otlp-proto"),
      import("@opentelemetry/api-logs"),
    ]);
    const provider = new LoggerProvider({
      resource,
      processors: [
        new BatchLogRecordProcessor({ exporter: new OTLPLogExporter() }),
      ],
    });
    logs.setGlobalLoggerProvider(provider);
    const serviceName = resource.attributes["service.name"];
    mirrorConsole(
      typeof serviceName === "string" ? serviceName : "app",
      logMode,
    );
    closers.push(() => provider.shutdown());
  }

  const ignored = exporterHosts();
  patchNodeHttpServer();
  patchBunServe();
  patchFetch(ignored);
  patchNodeHttpClient(ignored);
  await patchMcpSdk();

  shutdown = async () => {
    stopRuntime?.();
    await Promise.allSettled(closers.map((close) => close()));
  };
  // Flush buffered records before Railway stops the container. An app with its
  // own SIGTERM handler keeps control of exiting; otherwise we exit 143.
  process.on("SIGTERM", () => {
    const ownsSignal = process.listenerCount("SIGTERM") === 1;
    void shutdownTelemetry().finally(() => {
      if (ownsSignal) process.exit(143);
    });
  });
  return shutdown;
}
