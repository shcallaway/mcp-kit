# OTLP forwarder (see otlp-forward/main.go): stdlib-only Go, static binary.
FROM golang:1.27-alpine@sha256:116c17d8c68fa18fe4d06e6701246279c4640780f2b45d91282fa33b3bc8e3b1 AS otlp-forward
WORKDIR /src
COPY otlp-forward/ ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/otlp-forward .

# Alpine based: busybox sh, no bash, no jq.
FROM tailscale/tailscale:v1.106.6@sha256:b6f00ab1c0a8423591e587847c58ac21f64c043fc644a161a7f85791dbd94f45

COPY entrypoint.sh /usr/local/bin/tailnet-sidecar
RUN chmod 0755 /usr/local/bin/tailnet-sidecar
COPY --from=otlp-forward /out/otlp-forward /usr/local/bin/otlp-forward

# Ephemeral mode (the default for new nodes) keeps no state on disk: the node is
# deleted from the tailnet when the container stops, so a restart always gets
# its plain name back. Only a LEGACY node, enrolled before ephemeral mode, uses
# this directory: attach a Railway volume here to keep its identity (and IP).
# Railway services with a volume also never run two deployments at once, so an
# old container cannot hold the name while its replacement registers. No VOLUME
# instruction: Railway rejects it ("use Railway Volumes").
ENV TS_STATE_DIR=/var/lib/tailscale

# Userspace networking: no TUN device, no NET_ADMIN, nothing listening on the
# container's own interfaces. The only way in is the tailnet.
ENTRYPOINT ["/usr/local/bin/tailnet-sidecar"]
