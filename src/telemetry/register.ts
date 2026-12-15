// Side-effect entry for `bun --preload` / `node --import`. Env-gated: without
// an OTLP endpoint this does nothing and loads no OpenTelemetry SDK code.
import { initTelemetry } from "./index.js";

await initTelemetry();
