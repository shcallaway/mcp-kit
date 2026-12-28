# Changelog

## Unreleased

- Telemetry: `http.route` on server metrics and spans is bounded. Requests answered 404/405 (scanner paths) are `unmatched`, and a process emits at most 64 distinct routes (then `other`), so unknown paths no longer create one series each. The `url.path` span attribute is dropped (it duplicated the route).

## 0.13.0

- `mcp-server-ci.yml`: remove the `bun-version` input (breaking for callers that pass it). The Bun
  version is read from the repo: `packageManager` in `package.json`, else `.bun-version`, else the
  latest stable 1.x.
- Lint zero: no inline lint suppressions and no tier C baselines. Rows and API
  payloads in `smart-fhir`, `auth` and `email` are parsed with zod at the boundary,
  so `zod` is now a runtime dependency (the standalone telemetry build does not use it).
- `smart-fhir`: `FhirClient.read` no longer takes a type parameter and returns `FhirResource`;
  a body that is not a FHIR resource (or a search page that is not a Bundle) throws `SmartHttpError`.
- `pg` peer range is `>=8.15` (first release with ESM named exports), so `/db` imports `Pool` by name.
- `tailnet-redirect/server.ts` is type-checked with Bun types.

## 0.12.0

- One release method: a `v<version>` tag runs the shared `package-release.yml` from
  `shcallaway/lint` (check, build, `npm pack`) and attaches
  `shcallaway-mcp-kit-<version>.tgz` and `mcp-kit-telemetry.mjs` to the GitHub
  Release. Nothing is published to GitHub Packages or npm any more (older versions stay
  there); `publishConfig` is removed. Install by pinning the release tarball URL.
- `mcp-server-ci.yml`: remove the `github-packages` input, the `packages-token`
  secret, the registry `.npmrc` step and `packages: read`. Callers that passed them must drop them.
- Dependabot template: no registry block.

## 0.11.0

- Export the single-file telemetry build as `@shcallaway/mcp-kit/telemetry/standalone`
  so services can drop their committed copies of `mcp-kit-telemetry.mjs`.
- Replace Biome with `@shcallaway/lint` (`npm run lint` is `shcallaway-lint check`).
- Internal: split the SMART on FHIR tools and Postgres stores into smaller modules
  (no change to the public exports), stricter typing of optional fields.

## 0.10.1

- First public release.
- Publish versioned container images for the tailnet redirect and sidecar.

## 0.10.0

- Add MIT licensing and public installation and configuration documentation.
- Publish identical npm tarballs to GitHub Packages and GitHub Releases.
- Support reusable CI without GitHub Packages credentials.
- Require explicit OIDC issuer, edge DNS/ACME settings and redirect domain
  settings where those features are enabled. Review the README when upgrading.
- Configure any additional outbound trace propagation suffixes explicitly.
