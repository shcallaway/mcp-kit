# mcp-kit

mcp-kit is a TypeScript library for developers who self-host MCP servers.

[![CI](https://github.com/shcallaway/mcp-kit/actions/workflows/ci.yml/badge.svg)](https://github.com/shcallaway/mcp-kit/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/shcallaway/mcp-kit)](https://github.com/shcallaway/mcp-kit/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

```text
$ node --input-type=module -e 'import { parseList } from "@shcallaway/mcp-kit"; console.log(parseList("read,write"))'
[ 'read', 'write' ]
```

```sh
npm install https://github.com/shcallaway/mcp-kit/releases/download/v0.10.1/shcallaway-mcp-kit-0.10.1.tgz
```

## Install

```sh
npm install https://github.com/shcallaway/mcp-kit/releases/download/v0.10.1/shcallaway-mcp-kit-0.10.1.tgz
```

The runtime supports Node.js 22 or later, or Bun. Install it from the public release tarball (see the [reference](docs/reference.md)); there is no registry.

## Usage

`parseList("read,write")` returns the two values shown above. To compute the SHA-256 digest of a string, use `sha256Hex`:

```sh
node --input-type=module -e 'import { sha256Hex } from "@shcallaway/mcp-kit"; console.log(sha256Hex("hello"))'
```

```text
2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824
```

## How it works

Import runtime helpers from `@shcallaway/mcp-kit` or use a [module entry point](docs/reference.md#modules) for auth, Postgres, HTTP exposure, SMART on FHIR or telemetry. The repository also has [reusable CI](docs/reference.md#reusable-ci) and [Tailscale containers](docs/reference.md#tailscale-containers).

## Limitations

- This is a library, not a ready-to-run MCP server. The npm package does not contain the CI workflows or Tailscale images.
- HTTP host and path rules are not authentication. Keep authentication on the exposed routes.
- The SMART on FHIR reader is read-only and requires your own provider registration.

## Configuration

| Variable                         | Purpose                                          |
| -------------------------------- | ------------------------------------------------ |
| `PUBLIC_HOSTS`, `PUBLIC_PATHS`   | Restrict the routes served on listed hosts       |
| `BLOCKED_HOSTS`, `BLOCKED_PATHS` | Block routes on listed hosts                     |
| `OTEL_EXPORTER_OTLP_ENDPOINT`    | Turn on telemetry with a collector you configure |

See the [configuration reference](docs/reference.md#configuration) for auth, ingress, SMART on FHIR and telemetry settings.

## Development

```sh
npm ci
npm run typecheck && npm run lint && npm run build
```

PRs welcome; open an issue first for big changes.

Use Node.js 24 when building from source.

## Status

Actively maintained

---

Built by [Sherwood Callaway](https://sherwoodcallaway.com). [MIT licensed](LICENSE).
