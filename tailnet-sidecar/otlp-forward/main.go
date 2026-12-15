// otlp-forward: lets a Railway service reach the tailnet-only OTLP collector.
//
// Railway private networking stops at the project boundary and the sidecar's
// userspace tailscaled has no TUN device, so apps cannot dial a tailnet host.
// This relays OTLP/HTTP from the container's private address to the collector
// through tailscaled's outbound HTTP proxy (--outbound-http-proxy-listen) and
// adds the collector's bearer token, so services hold no collector credential.
//
// Env:
//
//	OTLP_FORWARD         collector base URL, e.g. https://otel.<tailnet>.ts.net (required)
//	OTLP_FORWARD_BEARER  bearer token for the collector (optional, sent as Authorization)
//	OTLP_FORWARD_LISTEN  default [::]:4318 (Railway private networking is IPv6)
//	OTLP_FORWARD_PROXY   default http://127.0.0.1:1055 (tailscaled outbound proxy); empty = direct
//
// Only POST /v1/logs, /v1/metrics and /v1/traces are relayed; anything else is
// a 404. The caller's Authorization header is never forwarded.
package main

import (
	"log"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"time"
)

const maxBody = 16 << 20

var allowed = map[string]bool{"/v1/logs": true, "/v1/metrics": true, "/v1/traces": true}

func env(key, fallback string) string {
	if v, ok := os.LookupEnv(key); ok {
		return v
	}
	return fallback
}

func newHandler(target *url.URL, bearer string, transport http.RoundTripper) http.Handler {
	proxy := &httputil.ReverseProxy{
		Rewrite: func(r *httputil.ProxyRequest) {
			r.SetURL(target)
			r.Out.Header.Del("Authorization")
			r.Out.Header.Del("Cookie")
			if bearer != "" {
				r.Out.Header.Set("Authorization", "Bearer "+bearer)
			}
		},
		Transport: transport,
		ErrorLog:  log.New(os.Stderr, "[otlp-forward] ", 0),
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if !allowed[r.URL.Path] {
			http.NotFound(w, r)
			return
		}
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, maxBody)
		proxy.ServeHTTP(w, r)
	})
	return mux
}

func main() {
	rawTarget := os.Getenv("OTLP_FORWARD")
	if rawTarget == "" {
		log.Fatal("[otlp-forward] OTLP_FORWARD is required")
	}
	target, err := url.Parse(rawTarget)
	if err != nil || target.Host == "" {
		log.Fatalf("[otlp-forward] OTLP_FORWARD is not a URL: %q", rawTarget)
	}
	transport := &http.Transport{
		MaxIdleConns:          8,
		IdleConnTimeout:       60 * time.Second,
		ResponseHeaderTimeout: 20 * time.Second,
	}
	if p := env("OTLP_FORWARD_PROXY", "http://127.0.0.1:1055"); p != "" {
		proxyURL, err := url.Parse(p)
		if err != nil {
			log.Fatalf("[otlp-forward] OTLP_FORWARD_PROXY is not a URL: %q", p)
		}
		transport.Proxy = http.ProxyURL(proxyURL)
	}
	listen := env("OTLP_FORWARD_LISTEN", "[::]:4318")
	server := &http.Server{
		Addr:              listen,
		Handler:           newHandler(target, os.Getenv("OTLP_FORWARD_BEARER"), transport),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
	}
	log.Printf("[otlp-forward] %s -> %s", listen, target.Redacted())
	log.Fatal(server.ListenAndServe())
}
