#!/bin/sh
# Tailnet edge. Joins a tailnet as a tagged node (tag:edge) and
# serves the pretty names:
#   <slug>.mcp.internal.<zone>  ->  https://<slug>.<tailnet>   (MCP servers)
#   <app>.internal.<zone>       ->  https://<app>.<tailnet>    (tailnet web apps)
# `tailscale serve` passes raw TCP :443 to Caddy (Caddyfile), which terminates TLS
# with a wildcard Let's Encrypt cert and proxies by label through tailscaled's
# SOCKS5 proxy. The certs loop (lego, DNS-01 through acme-dns: a one-time
# `_acme-challenge` CNAME per wildcard delegates the challenge, so renewals need
# no DNS credentials and no approvals) keeps the cert on the state volume.
#
# Fails closed: nothing is served on the tailnet until the cert exists and
# Caddy answers. It supervises itself: tailscaled or Caddy staying down exits
# non-zero so Railway's restart policy restarts the container.
#
# Env:
#   TS_AUTHKEY            required on first start: an OAuth client secret
#                         (tskey-client-...) with the tag:edge tag, or an auth key.
#                         "?preauthorized=true" is appended to a client secret
#                         if absent. Not needed once the state volume has the node.
#   ACMEDNS_ACCOUNTS      required: lego's acme-dns account file as JSON, one entry per
#                         challenged name, e.g. {"internal.<zone>": {"username": ...,
#                         "password": ..., "fulldomain": ..., "subdomain": ...,
#                         "server_url": "https://auth.acme-dns.io"}, "mcp.internal.<zone>": {...}}
#   EDGE_ZONE             required: DNS zone, e.g. example.com
#   TAILNET               required: MagicDNS suffix, e.g. example-tailnet.ts.net
#   TS_HOSTNAME           default edge
#   TS_TAGS               default tag:edge
#   TS_STATE_DIR          default /var/lib/tailscale (mount the volume here)
#   TS_UNHEALTHY_SECONDS  default 120
#   ACME_EMAIL required: ACME account contact. ACME_SERVER optional: ACME directory URL.
set -eu

log() { printf '[tailnet-edge] %s\n' "$*"; }
die() { log "fatal: $*"; exit 1; }

: "${ACMEDNS_ACCOUNTS:?ACMEDNS_ACCOUNTS is required}"
: "${ACME_EMAIL:?ACME_EMAIL is required}"
: "${EDGE_ZONE:?EDGE_ZONE is required}"
: "${TAILNET:?TAILNET is required}"
TS_HOSTNAME="${TS_HOSTNAME:-edge}"
TS_TAGS="${TS_TAGS:-tag:edge}"
TS_STATE_DIR="${TS_STATE_DIR:-/var/lib/tailscale}"
TS_UNHEALTHY_SECONDS="${TS_UNHEALTHY_SECONDS:-120}"
TS_SOCKET="${TS_SOCKET:-/var/run/tailscale/tailscaled.sock}"
TS_POLL_SECONDS="${TS_POLL_SECONDS:-5}"
TS_SOCKS="${TS_SOCKS:-127.0.0.1:1055}"
LEGO_PATH="$TS_STATE_DIR/lego"
CRT="$LEGO_PATH/certificates/edge.crt"
# Regex-escaped zone for the Caddyfile matchers.
EDGE_ZONE_RE="$(printf '%s' "$EDGE_ZONE" | sed 's/\./\\./g')"
export TS_STATE_DIR TAILNET EDGE_ZONE EDGE_ZONE_RE LEGO_PATH

mkdir -p "$TS_STATE_DIR" "$LEGO_PATH" "$(dirname "$TS_SOCKET")"
rm -f "$TS_SOCKET"

ts() { tailscale --socket="$TS_SOCKET" "$@"; }

# BackendState from `tailscale status --json` without jq.
backend_state() {
  ts status --json 2>/dev/null |
    sed -n 's/^[[:space:]]*"BackendState":[[:space:]]*"\([A-Za-z]*\)".*/\1/p' |
    head -n 1
}

tailscaled \
  --tun=userspace-networking \
  --socks5-server="$TS_SOCKS" \
  --state="$TS_STATE_DIR/tailscaled.state" \
  --socket="$TS_SOCKET" &
tailscaled_pid=$!
caddy_pid=""
certs_pid=""

stop() {
  log "stopping"
  [ -z "$caddy_pid" ] || kill "$caddy_pid" 2>/dev/null || true
  [ -z "$certs_pid" ] || kill "$certs_pid" 2>/dev/null || true
  kill "$tailscaled_pid" 2>/dev/null || true
  wait "$tailscaled_pid" 2>/dev/null || true
}
trap 'stop; exit 0' TERM INT

alive() { kill -0 "$tailscaled_pid" 2>/dev/null; }

waited=0
until [ -n "$(backend_state)" ]; do
  alive || die "tailscaled exited during startup"
  [ "$waited" -lt 30 ] || die "tailscaled did not answer within 30s"
  sleep 1
  waited=$((waited + 1))
done

state="$(backend_state)"
log "backend state at start: $state"
up_args="--hostname=$TS_HOSTNAME --advertise-tags=$TS_TAGS --accept-dns=false --accept-routes=false --timeout=60s"
if [ "$state" = "NeedsLogin" ] || [ "$state" = "NoState" ]; then
  [ -n "${TS_AUTHKEY:-}" ] || die "node needs login and TS_AUTHKEY is not set"
  key="$TS_AUTHKEY"
  case "$key" in
    tskey-client-*)
      case "$key" in *preauthorized=*) ;; *) key="${key}?preauthorized=true" ;; esac
      ;;
  esac
  # shellcheck disable=SC2086
  ts up $up_args ${TS_EXTRA_ARGS:-} --auth-key="$key" || die "tailscale up failed"
else
  # Already enrolled: re-apply flags without spending a key.
  # shellcheck disable=SC2086
  ts up $up_args ${TS_EXTRA_ARGS:-} || die "tailscale up failed"
fi
log "tailnet IPv4: $(ts ip -4 2>/dev/null | head -n 1)"

# lego reads its acme-dns accounts from this file (key = the challenged name).
umask 077
printf '%s' "$ACMEDNS_ACCOUNTS" >"$LEGO_PATH/acme-dns.json"
umask 022

certs_loop() {
  export HOME="$LEGO_PATH" ACME_DNS_API_BASE=https://auth.acme-dns.io \
    ACME_DNS_STORAGE_PATH="$LEGO_PATH/acme-dns.json" LEGO_LOG_FORMAT=text
  [ -z "${ACME_SERVER:-}" ] || set -- --server "$ACME_SERVER"
  while :; do
    before="$(cksum "$CRT" 2>/dev/null || true)"
    if [ -s "$CRT" ]; then action="renew --days 30"; else action=run; fi
    # shellcheck disable=SC2086
    if lego --accept-tos --email "$ACME_EMAIL" \
      --path "$LEGO_PATH" --filename edge --dns acme-dns "$@" \
      --domains "*.internal.$EDGE_ZONE" --domains "*.mcp.internal.$EDGE_ZONE" \
      --dns.resolvers 1.1.1.1:53 --dns.resolvers 8.8.8.8:53 $action; then
      after="$(cksum "$CRT" 2>/dev/null || true)"
      if [ "$before" != "$after" ]; then
        log "wildcard certificate issued/renewed; restarting caddy"
        [ ! -f /tmp/caddy.pid ] || kill "$(cat /tmp/caddy.pid)" 2>/dev/null || true
      fi
      sleep 43200
    elif [ -s "$CRT" ]; then
      log "lego renewal failed; retrying in 1h"
      sleep 3600
    else
      log "lego could not issue the certificate (are the _acme-challenge CNAMEs in place?); retrying in 5m"
      sleep 300
    fi
  done
}
certs_loop &
certs_pid=$!

start_caddy() {
  XDG_CONFIG_HOME=/tmp/caddy-config XDG_DATA_HOME="$TS_STATE_DIR/caddy-data" HOME=/tmp \
    caddy run --config /etc/caddy/Caddyfile --adapter caddyfile &
  caddy_pid=$!
  echo "$caddy_pid" >/tmp/caddy.pid
  log "caddy started (pid $caddy_pid)"
}
# A killed child stays a zombie until reaped, and kill -0 still succeeds on it: read its state.
caddy_alive() {
  [ -n "$caddy_pid" ] && [ -r "/proc/$caddy_pid/status" ] && ! grep -q '^State:[[:space:]]*Z' "/proc/$caddy_pid/status"
}
# The edge's own name answers 200 "ok" from Caddy (Caddyfile, `@self`).
caddy_ready() {
  code="$(curl -sk -m 3 -o /dev/null -w '%{http_code}' \
    --resolve "edge.internal.$EDGE_ZONE:8443:127.0.0.1" \
    "https://edge.internal.$EDGE_ZONE:8443/" 2>/dev/null || true)"
  [ "$code" = 200 ]
}

serving=0
serve_failed_logged=0
set_serve() { # on | off
  ts serve reset >/dev/null 2>&1 || true
  if [ "$1" = on ]; then
    if out="$(ts serve --bg --tcp=443 tcp://127.0.0.1:8443 2>&1)"; then
      serving=1
      serve_failed_logged=0
      log "serving tcp:443 -> caddy (127.0.0.1:8443)"
    else
      serving=0
      if [ "$serve_failed_logged" = 0 ]; then
        serve_failed_logged=1
        log "tailscale serve failed: $out"
      fi
    fi
  else
    serving=0
  fi
}

# Supervision. Healthy = Running, and (once the cert exists) Caddy ready and
# served. Before the first cert only Running counts, so a missing DNS record
# for the challenge doesn't crash-loop the node. The clock only starts when
# unhealthy, so a flap shorter than the window self-heals.
unhealthy_since=0
cert_waiting_logged=0
while :; do
  alive || die "tailscaled exited"
  now="$(date +%s)"
  healthy=0
  if [ "$(backend_state)" = "Running" ]; then
    if [ -s "$CRT" ]; then
      caddy_alive || start_caddy
      if caddy_alive && caddy_ready; then
        [ "$serving" = 1 ] || set_serve on
        [ "$serving" = 1 ] && healthy=1
      fi
    else
      [ "$cert_waiting_logged" = 1 ] || log "waiting for the wildcard certificate; serving nothing yet"
      cert_waiting_logged=1
      [ "$serving" = 0 ] || set_serve off
      healthy=1
    fi
  else
    serving=0
  fi
  if [ "$healthy" = 1 ]; then
    unhealthy_since=0
  else
    [ "$unhealthy_since" -ne 0 ] || unhealthy_since="$now"
    if [ $((now - unhealthy_since)) -ge "$TS_UNHEALTHY_SECONDS" ]; then
      die "not healthy (tailnet Running, caddy ready, serve on) for ${TS_UNHEALTHY_SECONDS}s"
    fi
  fi
  # `sleep` in the foreground delays TERM handling by at most one poll.
  sleep "$TS_POLL_SECONDS" &
  wait $! || true
done
