# Tailnet edge

A userspace Tailscale node that proxies `https://<name>.internal.<zone>/`
and `https://<name>.mcp.internal.<zone>/` to `https://<name>.<tailnet>/`.
Build with `docker build tailnet-edge` from the repository root. Don't attach
public ingress to this container. Persist `/var/lib/tailscale` to retain the
node identity and certificates.

| Variable                               | Meaning                                                                           |
| -------------------------------------- | --------------------------------------------------------------------------------- |
| `EDGE_ZONE`                            | Required: DNS zone, e.g. `example.com`                                            |
| `TAILNET`                              | Required: MagicDNS suffix, e.g. `example-tailnet.ts.net`                          |
| `ACME_EMAIL`                           | Required: ACME account contact email                                              |
| `ACMEDNS_ACCOUNTS`                     | Required: lego acme-dns JSON keyed by `internal.<zone>` and `mcp.internal.<zone>` |
| `TS_AUTHKEY`                           | First join: tagged Tailscale auth key or OAuth client secret                      |
| `TS_HOSTNAME`, `TS_TAGS`               | Defaults: `edge`, `tag:edge`                                                      |
| `TS_STATE_DIR`, `TS_UNHEALTHY_SECONDS` | Defaults: `/var/lib/tailscale`, `120`                                             |
| `ACME_SERVER`                          | Optional ACME directory URL (e.g. staging for initial setup)                      |

Point wildcard DNS for both names at the edge's Tailscale IP. Delegate each
`_acme-challenge` name via the corresponding acme-dns CNAME for DNS-01.
Tailscale Serve passes TCP 443 to Caddy, which terminates wildcard TLS and
proxies over the loopback SOCKS5 listener. Grant clients access to the edge
on TCP 443 and grant the edge access only to the backend nodes it fronts.
`edge.internal.<zone>` serves an edge health response; `mcp.internal.<zone>`
is reserved and returns 404. Traffic isn't served before the cert is ready.
