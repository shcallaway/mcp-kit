# Changelog

## Unreleased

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
