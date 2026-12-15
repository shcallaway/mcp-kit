# Tailnet sidecar

Build from the repo root with `docker build tailnet-sidecar`. The sidecar
joins Tailscale using userspace networking and uses Tailscale Serve to proxy
`https://<TS_HOSTNAME>.<tailnet>.ts.net/` to a private backend. Enable HTTPS
certificates on the tailnet. Give the sidecar private network access to the
backend, not a public domain. Use tailnet ACLs and keep app authentication.

| Variable              | Meaning                                                                                                        |
| --------------------- | -------------------------------------------------------------------------------------------------------------- |
| `TS_HOSTNAME`         | Required node name, e.g. `mcp-example`                                                                         |
| `TS_AUTHKEY`          | Required on join: reusable ephemeral tagged key or OAuth client secret                                         |
| `UPSTREAM`            | Private target, e.g. `http://api.railway.internal:8080`; may be omitted only in OTLP forward-only mode         |
| `TS_EPHEMERAL`        | `1` for ephemeral, `0` for persistent. Defaults to ephemeral unless state already exists                       |
| `TS_TAGS`             | Tags on join: use those already on the ephemeral key; legacy default `tag:mcp-server`                          |
| `TS_STATE_DIR`        | Default `/var/lib/tailscale`. Mount it to retain certificates and, in persistent mode, node identity           |
| `TS_HTTPS_PORT`       | Default `443`                                                                                                  |
| `OTLP_FORWARD`        | Optional collector base URL, e.g. `https://otel.example-tailnet.ts.net`; forward-only when `UPSTREAM` is unset |
| `OTLP_FORWARD_BEARER` | Optional collector token, held by the sidecar rather than the app                                              |
| `OTLP_FORWARD_LISTEN` | Default `[::]:4318`; keep this on a trusted private network                                                    |

The app points `OTEL_EXPORTER_OTLP_ENDPOINT` at the sidecar's private address
and port. Only OTLP POST paths are relayed; the forwarder sets its own auth.
The sidecar checks its assigned node name and retries when names collide;
persistent mode preserves the saved identity. See the [entry script](entrypoint.sh)
for advanced join, retry and health settings. On Railway, use the service
root `tailnet-sidecar` and attach any volume at the configured state path.
