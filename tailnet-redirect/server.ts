// Redirect-only service: <label>.<REDIRECT_DOMAIN>/<path>?<query>
//   -> 308 to <label>.<TS_TAILNET_SUFFIX>/<path>?<query> (same scheme: https).
// The bare REDIRECT_DOMAIN -> 308 to APEX_HOST. No lists, no proxying, no state:
// any single DNS label maps to the node of the same name; whether that node
// exists (and is reachable) is the tailnet's business, not this service's.
function required(name: string, hint = ""): string {
  const value = process.env[name]?.trim().toLowerCase();
  if (value === undefined || value === "")
    throw new Error(name + " is required" + hint);
  return value;
}
const suffix = required("TS_TAILNET_SUFFIX", " (the tailnet DNS name)");
const domain = required("REDIRECT_DOMAIN");
const apexHost = required("APEX_HOST");
const port = Number(process.env.PORT ?? 8080);

// One valid DNS label. Anything else (dots, slashes, '@', backslashes) is
// refused, so the Location host is always <label>.<suffix>: no open redirect.
const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

Bun.serve({
  port,
  fetch(req) {
    let url: URL;
    try {
      url = new URL(req.url);
    } catch {
      return new Response("bad request\n", { status: 400 });
    }
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    if (host === domain)
      return Response.redirect("https://" + apexHost + "/", 308);
    if (host.endsWith("." + domain)) {
      const label = host.slice(0, -(domain.length + 1));
      if (!LABEL.test(label))
        return new Response("not found\n", { status: 404 });
      return Response.redirect(
        "https://" + label + "." + suffix + url.pathname + url.search,
        308,
      );
    }
    // Any other Host (the Railway default domain, probes) is not a redirect target.
    if (url.pathname === "/healthz") return new Response("ok\n");
    return new Response("not found\n", { status: 404 });
  },
});
console.log(
  "tailnet-redirect: *." + domain + " -> *." + suffix + " on :" + port,
);
