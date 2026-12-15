# Tailnet redirect

Redirect-only Bun service; no state or proxying. `<name>.<REDIRECT_DOMAIN>`
returns a 308 to `https://<name>.<TS_TAILNET_SUFFIX>` preserving path and query.
The bare redirect domain returns a 308 to `https://<APEX_HOST>/`. Names must
be a single DNS label. Unmatched hosts return 404 except for `/healthz`.
The redirect itself can be public; tailnet access still controls the target.

| Variable            | Meaning                                 |
| ------------------- | --------------------------------------- |
| `TS_TAILNET_SUFFIX` | Required: e.g. `example-tailnet.ts.net` |
| `REDIRECT_DOMAIN`   | Required: e.g. `short.example.com`      |
| `APEX_HOST`         | Required: e.g. `www.example.com`        |
| `PORT`              | Default `8080`                          |

Build with `docker build tailnet-redirect` from the repo root or use
`tailnet-redirect` as the service root on Railway. Configure HTTPS ingress
and DNS for the apex and wildcard of the redirect domain. Don't use the
redirect apex itself as `APEX_HOST` (that would loop).
