# Changelog

## Unreleased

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
