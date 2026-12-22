import { basename } from "node:path";

import { hasText } from "../text.js";

type Env = Record<string, string | undefined>;

/** Telemetry is on only when an OTLP endpoint is configured (any signal). Everything else is a no-op. */
export function isTelemetryEnabled(env: Env = process.env): boolean {
  if (env.OTEL_SDK_DISABLED === "true") return false;
  return [
    env.OTEL_EXPORTER_OTLP_ENDPOINT,
    env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT,
    env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT,
    env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT,
  ].some(isSet);
}

/** An env var counts as set only when it is not empty. */
function isSet(value: string | undefined): value is string {
  return value !== undefined && value !== "";
}

export function signalEnabled(
  signal: "logs" | "metrics" | "traces",
  env: Env = process.env,
): boolean {
  if (!isTelemetryEnabled(env)) return false;
  if (env[`OTEL_${signal.toUpperCase()}_EXPORTER`] === "none") return false;
  return (
    isSet(env.OTEL_EXPORTER_OTLP_ENDPOINT) ||
    isSet(env[`OTEL_EXPORTER_OTLP_${signal.toUpperCase()}_ENDPOINT`])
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
    if (!hasText(url)) continue;
    try {
      hosts.push(new URL(url).hostname);
    } catch {
      // not a URL: nothing to exclude
    }
  }
  return hosts;
}

/** The Bun runtime's version when running under Bun, else undefined. */
function bunVersion(): string | undefined {
  const bun: unknown = Reflect.get(globalThis, "Bun");
  if (typeof bun !== "object" || bun === null) return undefined;
  const version: unknown = Reflect.get(bun, "version");
  return typeof version === "string" ? version : undefined;
}

function isBun(): boolean {
  return typeof Reflect.get(globalThis, "Bun") === "object";
}

function runtimeName(): "bun" | "nodejs" {
  return isBun() ? "bun" : "nodejs";
}

function serviceName(env: Env, fallbackName: string | undefined): string {
  const project = env.RAILWAY_PROJECT_NAME;
  const service = env.RAILWAY_SERVICE_NAME;
  if (!isSet(project)) return fallbackName ?? basename(process.cwd());
  const main = !isSet(service) || service === "api" || service === project;
  return main ? project : `${project}-${service}`;
}

/**
 * Resource attributes derived from Railway's own variables, so no per-service
 * list is kept by hand. OTEL_SERVICE_NAME / OTEL_RESOURCE_ATTRIBUTES still
 * override (the caller merges the env detector over this).
 *
 * service.name = Railway project name, or `<project>-<service>` when the
 * service is not the project's main one (`api`, or named like the project).
 */
/** railway.* attributes for whichever Railway ids are set. */
function railwayIds(env: Env): Record<string, string> {
  const ids: Record<string, string> = {};
  const names: [string, string | undefined][] = [
    ["railway.deployment.id", env.RAILWAY_DEPLOYMENT_ID],
    ["railway.project.id", env.RAILWAY_PROJECT_ID],
    ["railway.service.id", env.RAILWAY_SERVICE_ID],
    ["railway.service.name", env.RAILWAY_SERVICE_NAME],
  ];
  for (const [key, value] of names) {
    if (value !== undefined && value !== "") ids[key] = value;
  }
  return ids;
}

export function resourceAttributes(
  env: Env = process.env,
  fallbackName?: string,
): Record<string, string | number> {
  const name = serviceName(env, fallbackName);
  const environment =
    env.RAILWAY_ENVIRONMENT_NAME ?? env.NODE_ENV ?? "development";
  const attrs: Record<string, string | number> = {
    "service.name": name,
    "service.namespace": env.MCPKIT_OTEL_NAMESPACE ?? "personal",
    "deployment.environment": environment,
    "deployment.environment.name": environment,
    "process.runtime.name": runtimeName(),
    "process.runtime.version":
      bunVersion() ?? process.versions.node,
  };
  const sha = env.RAILWAY_GIT_COMMIT_SHA ?? env.GIT_SHA ?? env.SOURCE_COMMIT;
  if (hasText(sha)) attrs["service.version"] = sha;
  const instance = env.RAILWAY_REPLICA_ID ?? env.RAILWAY_DEPLOYMENT_ID;
  if (hasText(instance)) attrs["service.instance.id"] = instance;
  Object.assign(attrs, railwayIds(env));
  return attrs;
}
