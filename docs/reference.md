# mcp-kit reference

Back to the [README](../README.md).

## Install

### From a GitHub Release (no token needed)

Choose a version on the [public Releases page](https://github.com/shcallaway/mcp-kit/releases)
and copy the `shcallaway-mcp-kit-<version>.tgz` asset URL. For example, substituting
an actual published version for `X.Y.Z`:

```sh
npm install https://github.com/shcallaway/mcp-kit/releases/download/vX.Y.Z/shcallaway-mcp-kit-X.Y.Z.tgz
```

This is the only way to install mcp-kit: no `.npmrc`, registry or token. Pin the exact URL and
commit the resulting lockfile. Only assets hosted on the public repository are
anonymous; a release on a private repository still requires credentials.

## Modules

| Import (beneath `@shcallaway/mcp-kit`) | Purpose                                                                                                                        |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Root                                   | Timing-safe comparison, hashing, rate limiting, token and encryption helpers, email and env helpers, HTTP exposure middleware  |
| `/auth`                                | Better Auth portals with Google, OIDC and magic links; install `better-auth` and `pg` as peers                                 |
| `/db`                                  | Postgres pools and advisory locks; install `pg`                                                                                |
| `/public-surface`                      | Hono/Express host and path policies without auth or database peers                                                             |
| `/smart-fhir`                          | Standalone SMART discovery, PKCE launch, JWKS, token exchange, read-only FHIR fetch and shared tools; optional Postgres stores |
| `/telemetry`                           | OpenTelemetry initialization and helpers                                                                                       |
| `/telemetry/register`                  | Opt-in side-effect preload                                                                                                     |
| `/package.json`                        | Package metadata                                                                                                               |

## Configuration

### Portal auth

Call `createPortalAuth(pool, config)` with an app name, base URL, secret and
allowed emails. Use `migratePortalAuth` to apply the portal schema.
`portalAuthConfigFromEnv` takes `baseURL`, `secret`, `ownerEmail` and magic-link
email copy, and reads the following optional integrations:

| Variable                                                                         | Behavior                                                                                                                    |
| -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `ALLOWED_EMAILS`                                                                 | Comma-separated addresses in addition to the owner; `*` opts into open sign-in                                              |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`                                       | Enable Google sign-in when both are configured                                                                              |
| `RESEND_API_KEY`, `AUTH_EMAIL_FROM`                                              | Enable Resend magic links                                                                                                   |
| `SHERWOOD_AUTH_CLIENT_ID`, `SHERWOOD_AUTH_CLIENT_SECRET`, `SHERWOOD_AUTH_ISSUER` | Enable OIDC with a confidential client and an explicit issuer URL; secret must be at least 32 characters for the env helper |

The historical `sherwood` config key and provider ID are retained so existing
linked accounts and callback registrations still work. Set `sherwood.issuer`
in code or `SHERWOOD_AUTH_ISSUER` at runtime; the library no longer uses an
implicit issuer. Use a trusted issuer URL supporting discovery, verified ID
tokens and `client_secret_basic`. Register `<baseURL>/auth/callback/sherwood`
for the default auth base path. Gmail and Googlemail comparisons preserve the
existing mailbox equivalence (case, dots and plus-tags).

### HTTP exposure

Mount `publicSurfaceHono()` before routes in Hono (e.g. `app.use("*", …)`) or
`publicSurfaceExpress()` at the root before route handling in Express.

- `PUBLIC_HOSTS` and `PUBLIC_PATHS` allow only listed routes on listed hosts.
  Example: `PUBLIC_HOSTS=mcp.example.com`, `PUBLIC_PATHS=/webhook,/ingest/*`.
- `BLOCKED_HOSTS` and `BLOCKED_PATHS` block listed routes on listed hosts.
  Example: `BLOCKED_HOSTS=api.example.com`, `BLOCKED_PATHS=/mcp/*`.
- Lists use commas. Hosts may be exact or `*.suffix`; paths may be exact or
  prefixes with `/*`. Modes can be combined and unlisted hosts are untouched.
  The middleware trusts the forwarded `Host`: make sure your ingress rejects
  unexpected hosts, including any hosting-provider default domain you don't
  intend to serve. This is not authentication; keep auth on exposed routes.

### SMART on FHIR

Supply your own FHIR base URL and SMART client registration. The module
supports S256 PKCE, public or confidential clients, and `private_key_jwt`
with public JWKS. `loadClientKeysFromEnv` reads `SMART_CLIENT_PRIVATE_KEY`
(PEM, base64-encoded PEM or JWK) and supports `_KID` and `_PREVIOUS` variants
of that variable. Store keys and token-encryption material separately from
public ingress where possible. The Postgres token store seals tokens and
serializes refreshes; the pending-auth store supports a separate worker.
The FHIR reader supports paging, synchronized resource caching and a
read-only tool catalog. Protect that cache and configure telemetry to avoid
exporting patient information. No provider account or data is included.

### OpenTelemetry

```sh
node --import @shcallaway/mcp-kit/telemetry/register dist/http.js
bun --preload @shcallaway/mcp-kit/telemetry/register src/index.ts
```

- The preload is inactive until `OTEL_EXPORTER_OTLP_ENDPOINT` or a per-signal
  `OTEL_EXPORTER_OTLP_{LOGS,METRICS,TRACES}_ENDPOINT` is configured. There is
  no default collector. The transport is OTLP/HTTP with protobuf; standard
  endpoint, header, service-name and resource env vars apply. Disable all
  exporters with `OTEL_SDK_DISABLED=true` or a signal with its exporter set to
  `none` (e.g. `OTEL_LOGS_EXPORTER=none`).
- `MCPKIT_OTEL_NAMESPACE` overrides the compatibility default `personal`;
  `OTEL_RESOURCE_ATTRIBUTES` and `OTEL_SERVICE_NAME` can override detected
  attributes. Railway deployments derive names/IDs from the runtime env.
- `MCPKIT_OTEL_PROPAGATE_HOSTS` is a comma-separated list of hosts or suffixes
  (e.g. `.example.com`) for outbound trace context. Default: `.railway.internal,.ts.net`.
  Set it to an empty string to disable propagation.
- `MCPKIT_OTEL_LOG_MODE`: `full` (default), `metadata` (minimize log content),
  or `off`. Scrubbing is not a guarantee against sensitive free-form logs.
  Request/response bodies, tool arguments and results are not captured by the
  instrumentation. Services should depend on `@shcallaway/mcp-kit` and preload
  `@shcallaway/mcp-kit/telemetry/register` instead of committing a copy of the
  telemetry file. Install the package from the public release tarball (no
  registry token needed). The single-file build is exported as
  `@shcallaway/mcp-kit/telemetry/standalone` and is also attached to every
  release as `mcp-kit-telemetry.mjs`; it needs the OTel dependencies listed in
  its header.

## Reusable CI

Start with [templates/ci.yml](../templates/ci.yml) and pin the reusable workflow
reference to the commit SHA of your chosen release:

```yaml
jobs:
  ci:
    permissions:
      contents: read
    uses: shcallaway/mcp-kit/.github/workflows/mcp-server-ci.yml@<full-commit-sha>
    with:
      runtime: node
      build: npm run build
```

This runs `npm ci`, lint and typecheck by default (set `lint: ""` and
`typecheck: ""` when the repo calls `shcallaway/lint`'s `checks.yml` instead,
so they do not run twice); `runtime: bun` switches to
Bun and a frozen install. The caller can set `install`, `audit`, `build`, optional
Postgres and `gui-ui` inputs. Dependencies install from the public release tarball URLs in
`package.json`, so the workflow writes no registry auth and the caller grants only
`contents: read`. Dependabot needs no registry secret either; update the pinned release URLs explicitly.

For Railway, `bundle` can build a self-contained deploy tree. CI can Docker-build
it and upload it on default-branch pushes. Use the separate
[`publish-railway-bundle.yml`](../.github/workflows/publish-railway-bundle.yml)
caller job with `contents: write` to publish it to `railway-bundle`. Resolve
private deps in CI and pack them into the bundle; never ship an `.npmrc` or
registry token to Railway.

## Tailscale containers

| Directory                                         | Purpose                                                                                     |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| [tailnet-sidecar](../tailnet-sidecar/README.md)   | Expose one private backend using Tailscale Serve, or forward OTLP to your tailnet collector |
| [tailnet-edge](../tailnet-edge/README.md)         | Serve wildcard custom domains on a tailnet and proxy by hostname label                      |
| [tailnet-redirect](../tailnet-redirect/README.md) | Public HTTPS shortcuts that redirect to private tailnet names, not a proxy                  |

## Build from source

Use Node.js 24 (see `.node-version`): `npm ci`, `npm run typecheck`,
`npm run lint`, and `npm run build`. `npm run lint` is `shcallaway-lint check`
(Oxlint, Oxfmt, typed Oxlint, tsc and knip from
[shcallaway/lint](https://github.com/shcallaway/lint)); `build` runs it first.
The Go forwarder is checked with gofmt, `go vet` and golangci-lint (staticcheck)
in CI. `npm pack` rebuilds the distribution; `npm run build:standalone`
produces the telemetry single-file build.
