#!/bin/sh
# Tailnet sidecar: joins one tailnet as a tagged node and serves
# https://<hostname>.<tailnet>.ts.net/ by proxying to UPSTREAM (normally the
# app's Railway private address). It supervises itself: any unrecoverable
# state exits non-zero so Railway's restart policy restarts the container.
#
# Two modes:
#   ephemeral (the default for new nodes): tailscaled keeps its state in
#     memory (--state=mem:) and registers an ephemeral node, so a clean stop
#     logs the node out and Tailscale deletes the device at once (a crash is
#     cleaned up by Tailscale within ~1h). A restart therefore always finds
#     its plain name free and never becomes <name>-1. The node needs a key on
#     EVERY start: use a reusable, ephemeral, pre-authorized auth key with the
#     node's tags baked in (it expires after at most 90 days, rotate it).
#   legacy persistent: a node enrolled before ephemeral mode keeps its
#     identity in $TS_STATE_DIR/tailscaled.state. Chosen automatically when
#     TS_EPHEMERAL is unset and that state file exists, so redeploying this
#     image never re-enrolls an old node. Convert by setting TS_EPHEMERAL=1.
#
# Never re-register under a new name (obsidian-1 incident, 2026-12-07; legacy mode): tailscaled
# answers NoState while it loads its saved node, which is "not loaded yet", never "needs login", so
# the script waits for a settled state; a failed `tailscale up` is retried in-process on the same
# daemon and state dir; die() stops tailscaled cleanly; the node's name is checked against TS_HOSTNAME
# after login and on every poll (ERROR log, non-zero exit after TS_NAME_GRACE_SECONDS); and `tailscale
# serve` is re-applied when the node is renamed, since serve entries are keyed by name.
#
# DERP-only by default. Direct UDP between a Railway container and the other
# tailnet peers is very slow (measured 2026-12-07 from the Mac mini: ~11-15
# KB/s through userspace tailscaled v1.104.7, so a 400 KB JS file took 28-36 s,
# while the mini's internet does 5.5 MB/s and ping is 59 ms). Forcing the relay
# (DERP "sfo") took the same file to 0.7 s (~600 KB/s, about 40x). So this
# script exports TS_DEBUG_ALWAYS_USE_DERP=true to tailscaled, which makes the
# node use DERP relays only and never attempt a direct path. Set
# TS_ALLOW_DIRECT=1 to opt out (tailscaled then keeps whatever
# TS_DEBUG_ALWAYS_USE_DERP the container already has, normally none).
#
# Env:
#   TS_AUTHKEY            required in ephemeral mode (every start), and on the
#                         first start in legacy mode: an auth key (ephemeral +
#                         reusable + tags baked in), or an OAuth client secret
#                         (tskey-client-...; "?preauthorized=true" and, in
#                         ephemeral mode, "&ephemeral=true" are appended).
#   TS_HOSTNAME           required: the node name, e.g. mcp-example
#   UPSTREAM              required: where to proxy, host:port or a URL,
#                         e.g. api.railway.internal:8080 (http:// assumed).
#                         May be omitted ONLY with OTLP_FORWARD: the node then
#                         joins the tailnet just to relay telemetry (forward-only,
#                         nothing is served, no TLS certificate is requested).
#   TS_EPHEMERAL          1 = ephemeral, 0 = legacy persistent; default: legacy
#                         only when a state file already exists, else 1
#   TS_TAGS               ephemeral: unset (the key carries the tags), or the
#                         exact tags of the key; legacy default tag:mcp-server
#   TS_NAME_CLAIM_ATTEMPTS  default 10: ephemeral re-registrations (6s apart)
#                         tried when the control plane hands out <name>-N
#                         because something else still holds <name>
#   TS_NAME_RECHECK_SECONDS default 900: how often a node that is stuck on a
#                         suffixed name retries the plain one
#   TS_CERT_RETRY_SECONDS default 1800: while the node has no TLS certificate
#                         (Let's Encrypt allows 50 new certificates a week for
#                         the whole tailnet domain), ask again this often. Use a
#                         shorter interval on the nodes that must get the next
#                         free slot first.
#   TS_STATE_DIR          default /var/lib/tailscale: ephemeral mode keeps TLS
#                         certificates here (mount a volume to keep them across
#                         restarts); legacy mode keeps the node identity here
#   TS_HTTPS_PORT         default 443
#   TS_UNHEALTHY_SECONDS  default 120: tolerated time without a Running node
#                         and a configured serve before exiting
#   TS_UP_ATTEMPTS        default 12: `tailscale up` tries (TS_UP_RETRY_SECONDS
#                         apart, default 10) on the SAME running tailscaled and
#                         state dir before giving up and exiting
#   TS_NAME_LOG_SECONDS   default 300: heartbeat `name-check ok <fqdn>` log line
#   TS_NAME_GRACE_SECONDS how long the node may carry a name other than
#                         TS_HOSTNAME (e.g. mcp-example-1) before exiting non-zero
#                         so Railway shows the deploy as crashed. Default 120
#                         (legacy) / 1200 (ephemeral: after the name-claim
#                         retries and one recheck)
#   TS_RELOGIN_GRACE_SECONDS default 60: a legacy node with a saved identity that
#                         reports NeedsLogin gets this long to recover on its
#                         own before the auth key is used (a fresh login
#                         registers a NEW machine, i.e. <name>-1)
#   TS_EXTRA_ARGS         extra `tailscale up` flags
#   TS_ALLOW_DIRECT       1 = do not force DERP-only (see the note above); default: unset
#   OTLP_FORWARD          optional: https://otel.<tailnet>.ts.net. Also relays
#                         OTLP/HTTP (logs, metrics, traces) from this
#                         container's Railway private address (:4318) to that
#                         tailnet-only collector, so the app just sets
#                         OTEL_EXPORTER_OTLP_ENDPOINT=http://<sidecar>.railway.internal:4318
#   OTLP_FORWARD_BEARER   the collector's bearer token, added by the forwarder
#                         (apps never hold it)
#   OTLP_FORWARD_LISTEN   default [::]:4318
set -eu

log() { printf '[tailnet-sidecar] %s\n' "$*"; }
tailscaled_pid=""
# Exit non-zero (Railway restarts the container) but stop tailscaled first, so its state file is
# flushed instead of cut off when the container's main process exits.
die() {
  log "fatal: $*"
  if [ -n "$tailscaled_pid" ]; then
    kill "$tailscaled_pid" 2>/dev/null || true
    wait "$tailscaled_pid" 2>/dev/null || true
  fi
  exit 1
}

: "${TS_HOSTNAME:?TS_HOSTNAME is required}"
forward_only=0
if [ -z "${UPSTREAM:-}" ]; then
  [ -n "${OTLP_FORWARD:-}" ] || die "UPSTREAM is required (host:port), or set OTLP_FORWARD for a forward-only node"
  forward_only=1
  UPSTREAM="none:0"
fi
TS_STATE_DIR="${TS_STATE_DIR:-/var/lib/tailscale}"
TS_HTTPS_PORT="${TS_HTTPS_PORT:-443}"
TS_UNHEALTHY_SECONDS="${TS_UNHEALTHY_SECONDS:-120}"
TS_SOCKET="${TS_SOCKET:-/tmp/tailscaled.sock}"
TS_POLL_SECONDS="${TS_POLL_SECONDS:-5}"
TS_NAME_CLAIM_ATTEMPTS="${TS_NAME_CLAIM_ATTEMPTS:-10}"
TS_NAME_RECHECK_SECONDS="${TS_NAME_RECHECK_SECONDS:-900}"
TS_CERT_RETRY_SECONDS="${TS_CERT_RETRY_SECONDS:-1800}"
TS_UP_ATTEMPTS="${TS_UP_ATTEMPTS:-12}"
TS_NAME_LOG_SECONDS="${TS_NAME_LOG_SECONDS:-300}"
TS_UP_RETRY_SECONDS="${TS_UP_RETRY_SECONDS:-10}"
TS_RELOGIN_GRACE_SECONDS="${TS_RELOGIN_GRACE_SECONDS:-60}"
CERT_OK_FILE="${TS_CERT_OK_FILE:-/tmp/tailnet-cert-ok}"
TS_TAILSCALED="${TS_TAILSCALED:-tailscaled}"
TS_CLI="${TS_CLI:-tailscale}"

case "$UPSTREAM" in
  *://*) target="$UPSTREAM" ;;
  *) target="http://$UPSTREAM" ;;
esac
case "$target" in
  http://*|https://*|https+insecure://*) ;;
  *) die "UPSTREAM must be host:port or an http(s):// URL" ;;
esac

# Mode: explicit TS_EPHEMERAL wins; otherwise an already-enrolled node stays
# persistent and everything else is ephemeral.
if [ -z "${TS_EPHEMERAL:-}" ]; then
  if [ -s "$TS_STATE_DIR/tailscaled.state" ]; then TS_EPHEMERAL=0; else TS_EPHEMERAL=1; fi
fi
case "$TS_EPHEMERAL" in
  1|true) TS_EPHEMERAL=1 ;;
  0|false) TS_EPHEMERAL=0 ;;
  *) die "TS_EPHEMERAL must be 1 or 0" ;;
esac
statedir_arg=""
if [ "$TS_EPHEMERAL" = 1 ]; then
  # --state=mem: keeps the node identity in memory, but TLS certificates need a
  # directory (without --statedir, `tailscale serve --https` fails with "no
  # TailscaleVarRoot"). With a volume mounted here the cert cache also survives
  # restarts, which keeps Let's Encrypt duplicate-certificate limits out of play.
  mkdir -p "$TS_STATE_DIR"
  state_arg="--state=mem:"
  statedir_arg="--statedir=$TS_STATE_DIR"
  TS_TAGS="${TS_TAGS:-}"
  [ -n "${TS_AUTHKEY:-}" ] || die "ephemeral mode needs TS_AUTHKEY on every start"
  log "mode: ephemeral (in-memory state, node is deleted when it stops)"
  TS_NAME_GRACE_SECONDS="${TS_NAME_GRACE_SECONDS:-1200}"
else
  mkdir -p "$TS_STATE_DIR"
  state_arg="--state=$TS_STATE_DIR/tailscaled.state"
  TS_TAGS="${TS_TAGS:-tag:mcp-server}"
  log "mode: legacy persistent (state in $TS_STATE_DIR); set TS_EPHEMERAL=1 to convert"
  TS_NAME_GRACE_SECONDS="${TS_NAME_GRACE_SECONDS:-120}"
fi
rm -f "$TS_SOCKET"

ts() { "$TS_CLI" --socket="$TS_SOCKET" "$@"; }

# BackendState from `tailscale status --json` without jq.
backend_state() {
  ts status --json 2>/dev/null |
    sed -n 's/^[[:space:]]*"BackendState":[[:space:]]*"\([A-Za-z]*\)".*/\1/p' |
    head -n 1
}

# The OTLP forwarder reaches the tailnet through tailscaled's outbound HTTP
# proxy; the proxy listens on loopback only and exists only when forwarding.
proxy_arg=""
[ -z "${OTLP_FORWARD:-}" ] || proxy_arg="--outbound-http-proxy-listen=127.0.0.1:1055"

# DERP-only unless opted out (why: see the header). tailscaled reads this
# envknob at startup.
if [ "${TS_ALLOW_DIRECT:-0}" = 1 ]; then
  log "direct UDP paths allowed (TS_ALLOW_DIRECT=1)"
else
  export TS_DEBUG_ALWAYS_USE_DERP=true
  log "DERP-only (set TS_ALLOW_DIRECT=1 to allow direct paths)"
fi

# shellcheck disable=SC2086
"$TS_TAILSCALED" \
  --tun=userspace-networking \
  "$state_arg" $statedir_arg $proxy_arg \
  --socket="$TS_SOCKET" &
tailscaled_pid=$!
fwd_pid=""

stop() {
  log "stopping"
  # Remove the ephemeral device immediately so the next start finds the plain
  # name free (tailscaled with mem: state also logs out on exit; this is the
  # explicit, bounded version of the same thing).
  if [ "$TS_EPHEMERAL" = 1 ]; then
    timeout 8 "$TS_CLI" --socket="$TS_SOCKET" logout >/dev/null 2>&1 || true
  fi
  [ -z "$fwd_pid" ] || kill "$fwd_pid" 2>/dev/null || true
  kill "$tailscaled_pid" 2>/dev/null || true
  wait "$tailscaled_pid" 2>/dev/null || true
}
trap 'stop; exit 0' TERM INT

alive() { kill -0 "$tailscaled_pid" 2>/dev/null; }

# Wait for the daemon's socket to answer.
waited=0
until [ -n "$(backend_state)" ]; do
  alive || die "tailscaled exited during startup"
  [ "$waited" -lt 30 ] || die "tailscaled did not answer within 30s"
  sleep 1
  waited=$((waited + 1))
done

# `tailscaled` answers with NoState (or nothing) until it has loaded its state; wait for a real one.
settle_state() {
  settled=0
  while [ "$settled" -lt 30 ]; do
    st="$(backend_state)"
    case "$st" in ""|NoState) ;; *) printf '%s' "$st"; return 0 ;; esac
    alive || return 1
    sleep 1
    settled=$((settled + 1))
  done
  printf '%s' "$(backend_state)"
}
had_state_file=no
[ ! -s "$TS_STATE_DIR/tailscaled.state" ] || had_state_file=yes
state="$(settle_state)" || die "tailscaled exited during startup"
log "backend state at start: ${state:-unknown}"
tag_arg=""
[ -z "$TS_TAGS" ] || tag_arg="--advertise-tags=$TS_TAGS"
up_args="--hostname=$TS_HOSTNAME $tag_arg --accept-dns=false --accept-routes=false --timeout=60s"

# The auth key as tailscale wants it. An OAuth client secret needs its
# attributes spelled out; a plain auth key already carries them.
authkey() {
  key="$TS_AUTHKEY"
  case "$key" in
    tskey-client-*)
      case "$key" in *preauthorized=*) ;; *) key="${key}?preauthorized=true" ;; esac
      if [ "$TS_EPHEMERAL" = 1 ]; then
        case "$key" in *ephemeral=*) ;; *) key="${key}&ephemeral=true" ;; esac
      fi
      ;;
  esac
  printf '%s' "$key"
}

register() {
  # shellcheck disable=SC2086
  "$TS_CLI" --socket="$TS_SOCKET" up $up_args ${TS_EXTRA_ARGS:-} --auth-key="$(authkey)"
}

# Bring the node up, retrying on the same tailscaled and state dir. A legacy node with a saved
# identity re-applies its flags without a key; the auth key is used only when the settled state is
# NeedsLogin, and with a saved identity on the volume we first give a transient control-plane error
# (fetch control key / context canceled) TS_RELOGIN_GRACE_SECONDS to clear, because a fresh login
# registers a NEW machine (<name>-1 while the old one still exists).
attempt=1
while :; do
  alive || die "tailscaled exited during tailscale up"
  st="$(backend_state)"
  if [ "$st" = "NeedsLogin" ] && [ "$had_state_file" = yes ] && [ "$TS_EPHEMERAL" = 0 ]; then
    waited=0
    while [ "$waited" -lt "$TS_RELOGIN_GRACE_SECONDS" ] && [ "$(backend_state)" = "NeedsLogin" ]; do
      sleep 2
      waited=$((waited + 2))
    done
    st="$(backend_state)"
    [ "$st" != "NeedsLogin" ] || log "WARNING: saved node is logged out (NeedsLogin for ${TS_RELOGIN_GRACE_SECONDS}s): logging in again with the auth key will register a NEW machine"
  fi
  if [ "$st" = "NeedsLogin" ] || [ "$st" = "NoState" ] || [ -z "$st" ]; then
    [ -n "${TS_AUTHKEY:-}" ] || die "node needs login and TS_AUTHKEY is not set"
    register && break
  else
    # Already enrolled (legacy): re-apply flags without spending a key.
    # shellcheck disable=SC2086
    ts up $up_args ${TS_EXTRA_ARGS:-} && break
  fi
  [ "$attempt" -lt "$TS_UP_ATTEMPTS" ] || die "tailscale up failed $TS_UP_ATTEMPTS times"
  log "tailscale up failed (try $attempt of $TS_UP_ATTEMPTS, backend state $st); retrying in ${TS_UP_RETRY_SECONDS}s on the same state"
  attempt=$((attempt + 1))
  sleep "$TS_UP_RETRY_SECONDS"
done

# The node's own name label, e.g. "gateway" or "gateway-1".
self_label() {
  ts status --json --peers=false 2>/dev/null |
    sed -n 's/^[[:space:]]*"DNSName":[[:space:]]*"\([^."]*\)\..*/\1/p' |
    head -n 1
}
want_label="$(printf '%s' "$TS_HOSTNAME" | tr '[:upper:]' '[:lower:]')"
# The full MagicDNS name (no trailing dot), e.g. gateway.example-tailnet.ts.net.
self_fqdn() {
  ts status --json --peers=false 2>/dev/null |
    sed -n 's/^[[:space:]]*"DNSName":[[:space:]]*"\([^"]*\)\.".*/\1/p' |
    head -n 1
}

# Ephemeral only: if the control plane gave us <name>-N because a device still
# holds <name> (a crashed predecessor, or an old overlapping deploy), log out
# (deletes this device) and register again until the plain name is ours.
claim_name() {
  [ "$TS_EPHEMERAL" = 1 ] || return 0
  attempt=1
  while [ "$(self_label)" != "$want_label" ]; do
    if [ "$attempt" -gt "$TS_NAME_CLAIM_ATTEMPTS" ]; then
      log "warning: still $(self_label), not $want_label, after $TS_NAME_CLAIM_ATTEMPTS tries; will retry every ${TS_NAME_RECHECK_SECONDS}s"
      return 1
    fi
    log "node is named '$(self_label)', wanted '$want_label': re-registering (try $attempt)"
    ts logout >/dev/null 2>&1 || true
    sleep 6
    register || log "re-register failed"
    attempt=$((attempt + 1))
  done
  log "node name: $want_label"
  return 0
}

claim_ok=1
claim_name || claim_ok=0
last_claim="$(date +%s)"

# Ask for the node's TLS certificate now instead of on the first visitor's
# handshake, and say so in the log. A fresh in-memory node has no cached cert
# unless its volume kept one, and Let's Encrypt limits a tailnet domain to 50
# new certificates a week (and one name to 5 duplicates), so avoid needless
# restarts. On failure (typically that rate limit) the supervision loop asks
# again every TS_CERT_RETRY_SECONDS; the marker file records success.
warm_cert() {
  fqdn="$(ts status --json --peers=false 2>/dev/null |
    sed -n 's/^[[:space:]]*"DNSName":[[:space:]]*"\([^"]*\)\.".*/\1/p' | head -n 1)"
  [ -n "$fqdn" ] || return 0
  if out="$(timeout 120 "$TS_CLI" --socket="$TS_SOCKET" cert --cert-file=/tmp/warm.crt --key-file=/tmp/warm.key "$fqdn" 2>&1)"; then
    log "cert ready for $fqdn"
    : >"$CERT_OK_FILE"
  else
    log "cert request for $fqdn failed (retrying every ${TS_CERT_RETRY_SECONDS}s): $out"
  fi
  rm -f /tmp/warm.crt /tmp/warm.key
}

cert_pid=""
last_cert="$(date +%s)"
start_cert() {
  if [ -n "$cert_pid" ] && kill -0 "$cert_pid" 2>/dev/null; then return 0; fi
  last_cert="$(date +%s)"
  warm_cert &
  cert_pid=$!
}

serve_ok=0
served_fqdn=""
serve_failed_logged=0
apply_serve() {
  if [ "$forward_only" = 1 ]; then
    # Nothing to serve: Running is healthy, and no certificate is needed.
    if [ "$serve_ok" = 0 ]; then log "forward-only: relaying OTLP, serving nothing"; fi
    serve_ok=1
    return 0
  fi
  if out="$(ts serve --bg --yes --https="$TS_HTTPS_PORT" "$target" 2>&1)"; then
    serve_ok=1
    served_fqdn="$(self_fqdn)"
    serve_failed_logged=0
    log "serving https:$TS_HTTPS_PORT -> $target as $served_fqdn"
    rm -f "$CERT_OK_FILE"
    start_cert
  else
    serve_ok=0
    if [ "$serve_failed_logged" = 0 ]; then
      serve_failed_logged=1
      log "tailscale serve failed (is HTTPS enabled for the tailnet?): $out"
    fi
  fi
}

# Telemetry relay (optional). Not fatal: a dead relay costs telemetry, never
# the app's tailnet access, so it is restarted by the supervision loop below.
start_forwarder() {
  [ -n "${OTLP_FORWARD:-}" ] || return 0
  if [ -n "$fwd_pid" ] && kill -0 "$fwd_pid" 2>/dev/null; then return 0; fi
  /usr/local/bin/otlp-forward &
  fwd_pid=$!
}

# Supervision: healthy means Running AND serve configured. The clock only
# starts when it is not, so a flap shorter than the window self-heals.
unhealthy_since=0
name_bad_since=0
last_name_log=0
last_name_ok_log=0
while :; do
  alive || die "tailscaled exited"
  start_forwarder
  now="$(date +%s)"
  if [ "$claim_ok" = 0 ] && [ $((now - last_claim)) -ge "$TS_NAME_RECHECK_SECONDS" ]; then
    last_claim="$now"
    serve_ok=0
    if claim_name; then claim_ok=1; fi
  fi
  if [ "$(backend_state)" = "Running" ]; then
    fqdn="$(self_fqdn)"
    # `tailscale serve` is keyed by the node's name: after a rename in the admin console the old
    # entry no longer matches ("no webserver configured for name/port"), so serve again.
    if [ "$serve_ok" = 1 ] && [ "$forward_only" = 0 ] && [ -n "$fqdn" ] && [ "$fqdn" != "$served_fqdn" ]; then
      log "node name changed from '$served_fqdn' to '$fqdn': re-applying serve"
      serve_ok=0
    fi
    [ "$serve_ok" = 1 ] || apply_serve
    if [ -n "$fqdn" ] && [ "${fqdn%%.*}" != "$want_label" ]; then
      [ "$name_bad_since" -ne 0 ] || name_bad_since="$now"
      if [ $((now - last_name_log)) -ge 60 ]; then
        last_name_log="$now"
        log "name-check ERROR: node is named '$fqdn', wanted '$want_label.*': a stale machine holds the name. Delete it in the Tailscale admin console and rename this node."
      fi
      if [ $((now - name_bad_since)) -ge "$TS_NAME_GRACE_SECONDS" ]; then
        die "node name is '${fqdn%%.*}', not '$want_label', for ${TS_NAME_GRACE_SECONDS}s"
      fi
    else
      [ "$name_bad_since" -eq 0 ] || { log "name-check ok $fqdn (name is right again)"; last_name_ok_log=0; }
      name_bad_since=0
      # Heartbeat the monitor reads through Railway logs (the host cannot reach a tag:mcp-server node):
      # the newest `name-check` line must be `ok` and recent.
      if [ -n "$fqdn" ] && [ $((now - last_name_ok_log)) -ge "$TS_NAME_LOG_SECONDS" ]; then
        last_name_ok_log="$now"
        log "name-check ok $fqdn"
      fi
    fi
  else
    serve_ok=0
  fi
  if [ "$serve_ok" = 1 ]; then
    unhealthy_since=0
    if [ ! -f "$CERT_OK_FILE" ] && [ $((now - last_cert)) -ge "$TS_CERT_RETRY_SECONDS" ]; then
      start_cert
    fi
  else
    [ "$unhealthy_since" -ne 0 ] || unhealthy_since="$now"
    if [ $((now - unhealthy_since)) -ge "$TS_UNHEALTHY_SECONDS" ]; then
      die "not Running with serve configured for ${TS_UNHEALTHY_SECONDS}s"
    fi
  fi
  # `sleep` in the foreground delays TERM handling by at most one poll.
  sleep "$TS_POLL_SECONDS" &
  wait $! || true
done
