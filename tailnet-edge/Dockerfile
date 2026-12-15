# Tailnet edge: one tagged node on a tailnet that serves the pretty
# names (*.internal and *.mcp.internal) and proxies each to the node named by
# its label. Same pinned Tailscale image as tailnet-sidecar, plus Caddy (TLS +
# routing) and lego (wildcard certs, DNS-01 through acme-dns, so renewals need
# no DNS credentials and no approvals).
# No VOLUME instruction: Railway rejects it; mount a Railway volume at
# /var/lib/tailscale (node identity + 100.x IP, certs, Caddy state).
FROM tailscale/tailscale:v1.104.7@sha256:72c1e19e0aedca96b8533bbb0b4368564410ff20b17e53b804eb6c1f04a31be4

RUN apk add --no-cache ca-certificates curl
COPY --from=caddy:2.11.7 /usr/bin/caddy /usr/local/bin/caddy
# lego v4 on purpose: the v5 CLI dropped the global flags used here.
RUN set -eu; cd /tmp; \
    curl -fsSL -o lego.tar.gz https://github.com/go-acme/lego/releases/download/v4.35.2/lego_v4.35.2_linux_amd64.tar.gz; \
    echo "ee5be4bf457de8e3efa86a51651c75c87f0ee0e4e9f3ae14f6034d68365770f3  lego.tar.gz" | sha256sum -c -; \
    tar -xzf lego.tar.gz -C /usr/local/bin lego; rm lego.tar.gz; lego --version

COPY Caddyfile /etc/caddy/Caddyfile
COPY entrypoint.sh /usr/local/bin/tailnet-edge
RUN chmod 0755 /usr/local/bin/tailnet-edge

ENV TS_STATE_DIR=/var/lib/tailscale
ENTRYPOINT ["/usr/local/bin/tailnet-edge"]
