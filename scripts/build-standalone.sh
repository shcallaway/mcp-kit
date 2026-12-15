#!/bin/sh
# Single-file build of the telemetry preload for services that cannot install
# @shcallaway/mcp-kit (no GitHub Packages access): the only dependencies left
# are the @opentelemetry/* packages named in the banner. Output:
# dist/standalone/mcp-kit-telemetry.mjs, attached to every GitHub release.
set -eu
cd "$(dirname "$0")/.."
version="$(node -p 'require("./package.json").version')"
deps="$(node -p 'Object.entries(require("./package.json").dependencies).map(([n,v])=>n+"@"+v).join(" ")')"
mkdir -p dist/standalone
npx esbuild src/telemetry/register.ts --bundle --platform=node --format=esm --target=es2022 \
  --external:'@opentelemetry/*' --external:'@modelcontextprotocol/*' \
  --banner:js="// biome-ignore-all lint: generated file
// biome-ignore-all format: generated file
// biome-ignore-all assist/source/organizeImports: generated file
// GENERATED from @shcallaway/mcp-kit v${version} (src/telemetry). Do not edit; replace with the dependency once this repo has package access.
// Requires: ${deps}
// Use: bun --preload ./mcp-kit-telemetry.mjs ...  |  node --import ./mcp-kit-telemetry.mjs ..." \
  --outfile=dist/standalone/mcp-kit-telemetry.mjs
