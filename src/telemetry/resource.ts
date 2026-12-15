import { basename } from "node:path";

type Env = Record<string, string | undefined>;

/** Telemetry is on only when an OTLP endpoint is configured (any signal). Everything else is a no-op. */
export function isTelemetryEnabled(env: Env = process.env): boolean {
  if (env.OTEL_SDK_DISABLED === "true") return false;
  return Boolean(
    env.OTEL_EXPORTER_OTLP_ENDPOINT ||
      env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT ||
      env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT ||
      env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT,
  );
}

export function signalEnabled(
  signal: "logs" | "metrics" | "traces",
  env: Env = process.env,
): boolean {
  if (!isTelemetryEnabled(env)) return false;
  if (env[`OTEL_${signal.toUpperCase()}_EXPORTER`] === "none") return false;
  return Boolean(
    env.OTEL_EXPORTER_OTLP_ENDPOINT ||
      env[`OTEL_EXPORTER_OTLP_${signal.toUpperCase()}_ENDPOINT`],
  );
}

/** Hostname of the OTLP endpoint, so the module never instruments its own exports. */
export function exporterHosts(env: Env = process.env): string[] {
  const urls = [
    env.OTEL_EXPORTER_OTLP_ENDPOINT,
    env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT,
    env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT,
    env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT,
  ];
  const hosts: string[] = [];
  for (const url of urls) {
    if (!url) continue;
    try {
      hosts.push(new URL(url).hostname);
    } catch {}
  }
  return hosts;
}

export function runtimeName(): "bun" | "nodejs" {
  return (globalThis as { Bun?: unknown }).Bun ? "bun" : "nodejs";
}

/**
 * Resource attributes derived from Railway's own variables, so no per-service
 * list is kept by hand. OTEL_SERVICE_NAME / OTEL_RESOURCE_ATTRIBUTES still
 * override (the caller merges the env detector over this).
 *
 * service.name = Railway project name, or `<project>-<service>` when the
 * service is not the project's main one (`api`, or named like the project).
 */
export function resourceAttributes(
  env: Env = process.env,
  fallbackName?: string,
): Record<string, string | number> {
  const project = env.RAILWAY_PROJECT_NAME;
  const service = env.RAILWAY_SERVICE_NAME;
  const main = !service || service === "api" || service === project;
  const name = project
    ? main
      ? project
      : `${project}-${service}`
    : (fallbackName ?? basename(process.cwd()) ?? "unknown_service");
  const environment =
    env.RAILWAY_ENVIRONMENT_NAME ?? env.NODE_ENV ?? "development";
  const attrs: Record<string, string | number> = {
    "service.name": name,
    "service.namespace": env.MCPKIT_OTEL_NAMESPACE ?? "personal",
    "deployment.environment": environment,
    "deployment.environment.name": environment,
    "process.runtime.name": runtimeName(),
    "process.runtime.version":
      (globalThis as { Bun?: { version?: string } }).Bun?.version ??
      process.versions.node,
  };
  const sha = env.RAILWAY_GIT_COMMIT_SHA ?? env.GIT_SHA ?? env.SOURCE_COMMIT;
  if (sha) attrs["service.version"] = sha;
  const instance = env.RAILWAY_REPLICA_ID ?? env.RAILWAY_DEPLOYMENT_ID;
  if (instance) attrs["service.instance.id"] = instance;
  if (env.RAILWAY_DEPLOYMENT_ID)
    attrs["railway.deployment.id"] = env.RAILWAY_DEPLOYMENT_ID;
  if (env.RAILWAY_PROJECT_ID)
    attrs["railway.project.id"] = env.RAILWAY_PROJECT_ID;
  if (env.RAILWAY_SERVICE_ID)
    attrs["railway.service.id"] = env.RAILWAY_SERVICE_ID;
  if (service) attrs["railway.service.name"] = service;
  return attrs;
}
