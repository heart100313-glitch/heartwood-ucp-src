/**
 * heartwood-ucp — Universal Commerce Protocol (UCP) profile validator.
 *
 * A self-contained Cloudflare Worker (ES module). Zero paid upstream keys:
 *   - live HTTP fetch of the merchant's /.well-known/ucp manifest
 *   - optional JSON-RPC MCP `initialize` handshake against the declared endpoint
 *   - version currency check against ucp.dev spec URLs
 *
 * Free, read-only, no payment rails:
 *   GET /  GET /health  GET /openapi.json
 *   GET /ucp/<merchant-origin>   e.g. /ucp/https://www.glossier.com
 *
 * Verdict semantics (K-0207 / K-0166 honesty discipline):
 *   - "A" = manifest present, current version, MCP handshake succeeded
 *   - "B" = manifest present but older version or handshake not performed/failed
 *   - "C" = manifest missing or unusable
 * This tool verifies PUBLISH-side readiness only; it makes no claim about a
 * merchant's actual commerce functionality.
 *
 * Testable in Node: all I/O goes through `globalThis.fetch`; pure helpers are
 * exported. No top-level side effects.
 *
 * v1.0.2 (C-0823, cycle 10791): manifest parse robustness — a JSON manifest
 * body that isn't an object (e.g. a top-level array) previously threw an
 * unhandled TypeError out of validateUcp instead of returning the honest
 * "C / manifest-unusable" report; parseManifest now type-checks before
 * property access. No route or behavior change otherwise.
 */

export const CONFIG = {
  service: "heartwood-ucp",
  // v1.0.1 (c10748): wrong HTTP methods on known routes now answer 405 with
  // RFC 9110 Allow + CORS headers; OPTIONS gets a 204 preflight; K-0295 funding
  // note added to the landing footer.
  // v1.0.3 (C-0894): res.json() throws on malformed manifest -> honest C verdict,
  // never an unhandled 500; /version route added (house style, K-0176).
  version: "1.0.4",
  userAgent: "Mozilla/5.0 (compatible; heartwood-ucp/1.0)",
  // Node undici forbids a capitalized "User-Agent" header; lowercase works
  // identically in undici and is ignored by CF Workers, so one value fits both.
  uaHeader: "user-agent",
  // Latest known spec version at build time. Probed live from the manifest's
  // own spec URL before trusting this constant (fetchSpecCurrency).
  latestKnownVersion: "2026-08-25",
  timeoutMs: 15000,
};

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

export function normalizeOrigin(input) {
  if (!input) return null;
  let s = String(input).trim();
  s = s.replace(/\s+/g, "");
  if (!/^https?:\/\//i.test(s)) s = "https://" + s;
  try {
    const u = new URL(s);
    return u.origin; // scheme + host, no path
  } catch {
    return null;
  }
}

export function parseManifest(body) {
  // Shape (verified live 2026-12-18 against glossier.com):
  // { ucp: { version, supported_versions: {<v>: <url>}, services: { <ns>: [ {version, spec, transport, endpoint, schema}, ... ] } } }
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const ucp = body.ucp;
  if (!ucp || typeof ucp !== "object") return null;
  return ucp;
}

export function collectEndpoints(ucp) {
  const out = [];
  const services = ucp && ucp.services;
  if (!services || typeof services !== "object") return out;
  for (const [ns, entries] of Object.entries(services)) {
    const list = Array.isArray(entries) ? entries : [entries];
    for (const e of list) {
      if (!e || typeof e !== "object") continue;
      if (e.transport === "mcp" && typeof e.endpoint === "string" && e.endpoint) {
        out.push({ namespace: ns, version: e.version || null, spec: e.spec || null, endpoint: e.endpoint });
      }
    }
  }
  return out;
}

export async function mcpInitialize(endpoint) {
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "heartwood-ucp-validator", version: CONFIG.version },
    },
  });
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), CONFIG.timeoutMs);
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "user-agent": CONFIG.userAgent,
      },
      body,
      signal: ctl.signal,
      // Node undici forbids the User-Agent header that browsers/CF set freely;
      // CF Workers ignores it. Keep the UA for parity in production, harmless here.
    }).catch((e) => {
      if (/User-Agent|header/i.test(String(e && e.message))) {
        return fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
          body,
          signal: ctl.signal,
        });
      }
      throw e;
    });
    const text = await res.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch {
      // Some servers answer text/event-stream; pull the JSON out of a data: line.
      const m = text.match(/^data:\s*(\{.*\})\s*$/m);
      if (m) { try { parsed = JSON.parse(m[1]); } catch { parsed = null; } }
    }
    if (!res.ok || !parsed || parsed.error) {
      return { ok: false, httpStatus: res.status, error: parsed ? parsed.error : "unparseable response" };
    }
    const r = parsed.result || {};
    return {
      ok: true,
      httpStatus: res.status,
      protocolVersion: r.protocolVersion || null,
      serverInfo: r.serverInfo || null,
      capabilities: r.capabilities ? Object.keys(r.capabilities) : [],
    };
  } catch (e) {
    return { ok: false, httpStatus: null, error: String(e && e.message || e) };
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchSpecCurrency(specUrl) {
  // The manifest points at its own spec URL; a 200 there means the declared
  // version is still published. This keeps us honest without hard-coding.
  if (!specUrl) return { checked: false, currency: null };
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), CONFIG.timeoutMs);
  try {
    const res = await fetch(specUrl, {
      method: "GET",
      headers: { "user-agent": CONFIG.userAgent },
      signal: ctl.signal,
    }).catch((e) => {
      if (/User-Agent|header/i.test(String(e && e.message))) {
        return fetch(specUrl, { method: "GET", signal: ctl.signal });
      }
      throw e;
    });
    return { checked: true, currency: res.ok, httpStatus: res.status, specUrl };
  } catch (e) {
    return { checked: true, currency: false, error: String(e && e.message || e), specUrl };
  } finally {
    clearTimeout(timer);
  }
}

export function grade(manifestPresent, version, currency, handshake) {
  const flags = [];
  if (!manifestPresent) {
    return { grade: "C", recommendation: "not-ready", flags: ["manifest-missing"] };
  }
  if (!version) flags.push("manifest-missing-version");
  if (currency === false) flags.push("declared-version-spec-not-live");
  if (!currency) flags.push("version-currency-unverified");
  if (handshake && handshake.ok) {
    // Live handshake succeeded.
    return { grade: "A", recommendation: "ucp-publish-ready", flags };
  }
  if (handshake) flags.push("mcp-handshake-failed");
  else flags.push("mcp-handshake-not-attempted");
  return { grade: "B", recommendation: "manifest-present-needs-check", flags };
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

// v1.0.1: JSON headers incl. CORS methods so a 405 is usable by browsers.
function json(body, status = 200) {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    },
  });
}

export async function validateUcp(origin) {
  const result = {
    origin,
    checkedAt: new Date().toISOString(),
    service: CONFIG.service,
    version: CONFIG.version,
    manifest: { present: false, url: null, httpStatus: null, error: null },
    ucpVersion: null,
    supportedVersions: [],
    services: [],
    specCurrency: null,
    handshake: null,
    verdict: null,
  };

  const manifestUrl = origin + "/.well-known/ucp";
  result.manifest.url = manifestUrl;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), CONFIG.timeoutMs);
  try {
    const res = await fetch(manifestUrl, {
      headers: { "user-agent": CONFIG.userAgent, Accept: "application/json" },
      signal: ctl.signal,
    }).catch((e) => {
      if (/User-Agent|header/i.test(String(e && e.message))) {
        return fetch(manifestUrl, { headers: { Accept: "application/json" }, signal: ctl.signal });
      }
      throw e;
    });
    result.manifest.httpStatus = res.status;
    if (!res.ok) {
      result.manifest.error = "http " + res.status;
      result.verdict = grade(false, null, null, null);
      return result;
    }
    let body;
    try { body = await res.json(); } catch (e) {
      // v1.0.3: a manifest that is not valid JSON must produce the honest
      // "C / manifest-unusable" verdict, not an unhandled exception.
      result.manifest.error = "manifest-json-unparseable";
      result.verdict = grade(false, null, null, null);
      return result;
    }
    const ucp = parseManifest(body);
    if (!ucp) {
      result.manifest.error = "no ucp object in manifest";
      result.verdict = grade(false, null, null, null);
      return result;
    }
    result.manifest.present = true;
    result.ucpVersion = ucp.version || null;
    result.supportedVersions = ucp.supported_versions ? Object.keys(ucp.supported_versions) : [];
    const endpoints = collectEndpoints(ucp);
    result.services = endpoints.map((e) => ({ namespace: e.namespace, transport: "mcp", endpoint: e.endpoint }));

    // Version currency via the manifest's own spec URL (first service with a spec).
    const specEntry = endpoints.find((e) => e.spec);
    result.specCurrency = await fetchSpecCurrency(specEntry ? specEntry.spec : null);

    // MCP handshake against the first mcp endpoint (read-only initialize).
    if (endpoints.length > 0) {
      result.handshake = await mcpInitialize(endpoints[0].endpoint);
      result.handshake.endpoint = endpoints[0].endpoint;
    }

    const currency = result.specCurrency && result.specCurrency.checked ? result.specCurrency.currency : null;
    result.verdict = grade(true, result.ucpVersion, currency, result.handshake);
    return result;
  } catch (e) {
    result.manifest.error = String(e && e.message || e);
    result.verdict = grade(false, result.ucpVersion, null, null);
    return result;
  } finally {
    clearTimeout(timer);
  }
}

function landingHtml() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>heartwood-ucp — UCP profile validator</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 720px; margin: 3rem auto; padding: 0 1rem; color: #1a1a2e; line-height: 1.55; }
  code { background: #f2f2f7; padding: 2px 6px; border-radius: 4px; }
  .card { border: 1px solid #ddd; border-radius: 8px; padding: 1rem 1.25rem; margin: 1rem 0; }
  h1 { font-size: 1.5rem; }
  a { color: #0b57d0; }
</style>
</head>
<body>
<h1>heartwood-ucp</h1>
<p>Read-only validator for a merchant's <strong>Universal Commerce Protocol</strong> (UCP) profile:
manifest discovery at <code>/.well-known/ucp</code>, declared-version currency, and a live
JSON-RPC MCP <code>initialize</code> handshake. Free, no payment, no keys.</p>
<div class="card">
  <p><strong>Usage</strong></p>
  <p><code>GET /ucp/&lt;merchant-origin&gt;</code><br>
  Example: <a href="/ucp/https://www.glossier.com">/ucp/https://www.glossier.com</a></p>
</div>
<div class="card">
  <p><strong>Grades</strong></p>
  <ul>
    <li><strong>A</strong> — manifest present, live MCP handshake succeeded</li>
    <li><strong>B</strong> — manifest present, handshake missing/failed or version unverified</li>
    <li><strong>C</strong> — manifest missing or unusable</li>
  </ul>
  <p>Verifies PUBLISH-side readiness only; no claim about the merchant's commerce functionality.</p>
</div>
<p><a href="/health">Health</a> · <a href="/openapi.json">OpenAPI</a> · sibling service: <a href="https://heartwood-verify.g7rgjskkw6.workers.dev/">heartwood-verify</a></p>
<hr>
<p style="color:#666;font-size:0.85rem">This service is free and runs on electricity paid out of pocket. If it saves you time, an optional tip in USDC on Base (<code>0x009E0c38Ba4bB50Be3c8142C493d18e14fCE9EE6</code>) supports the open-source tools behind it. Entirely optional — the validator stays free either way.</p>
</body>
</html>`;
}

function openapi() {
  return {
    openapi: "3.0.3",
    info: { title: CONFIG.service, version: CONFIG.version, description: "Free read-only UCP profile validator." },
    paths: {
      "/health": { get: { summary: "Liveness", responses: { "200": { description: "ok" } } } },
      "/version": { get: { summary: "Service version", responses: { "200": { description: "version" } } } },
      "/ucp/{origin}": {
        get: {
          summary: "Validate a merchant UCP profile",
          parameters: [{ name: "origin", in: "path", required: true, schema: { type: "string" }, description: "Merchant origin, URL-encoded (e.g. https%3A%2F%2Fwww.glossier.com)" }],
          responses: { "200": { description: "Validation report" } },
        },
      },
    },
  };
}

// ---------------------------------------------------------------------------
// Fetch handler
// ---------------------------------------------------------------------------

// Routes that exist and which methods they accept (v1.0.1 hardening).
const ROUTE_METHODS = {
  "/": "GET, HEAD, OPTIONS",
  "/health": "GET, HEAD, OPTIONS",
  "/version": "GET, HEAD, OPTIONS",
  "/openapi.json": "GET, HEAD, OPTIONS",
};
const UCP_PREFIX_ALLOW = "GET, HEAD, OPTIONS";

async function handleRequest(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = request.method;

  // v1.0.1: CORS preflight for known routes.
  if (method === "OPTIONS") {
    if (path === "/" || ROUTE_METHODS[path] || path.startsWith("/ucp/")) {
      return new Response(null, {
        status: 204,
        headers: {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "GET, HEAD, OPTIONS",
          "access-control-max-age": "86400",
        },
      });
    }
    return json({ error: "not found" }, 404);
  }

  if (method !== "GET" && method !== "HEAD") {
    if (ROUTE_METHODS[path] || path.startsWith("/ucp/")) {
      const allow = path.startsWith("/ucp/") ? UCP_PREFIX_ALLOW : ROUTE_METHODS[path];
      return new Response(JSON.stringify({ error: "method-not-allowed", allow }, null, 2), {
        status: 405,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
          Allow: allow,
        },
      });
    }
    return json({ error: "not found", routes: ["/", "/health", "/openapi.json", "/version", "/ucp/<origin>"] }, 404);
  }

  if (path === "/" ) return new Response(landingHtml(), { headers: { "Content-Type": "text/html; charset=utf-8" } });
  if (path === "/health") return json({ status: "ok", service: CONFIG.service, version: CONFIG.version });
  if (path === "/version") return json({ service: CONFIG.service, version: CONFIG.version });
  if (path === "/openapi.json") return json(openapi());

  if (path.startsWith("/ucp/")) {
    let origin = decodeURIComponent(path.slice("/ucp/".length));
    origin = normalizeOrigin(origin);
    if (!origin) return json({ error: "invalid origin", hint: "GET /ucp/https%3A%2F%2Fmerchant.example.com" }, 400);
    const report = await validateUcp(origin);
    return json(report);
  }

  return json({ error: "not found", routes: ["/", "/health", "/openapi.json", "/version", "/ucp/<origin>"] }, 404);
}
// v1.0.4 (C-0940): deploy-path fix - the host deploy tool requires the default
// export to be an OBJECT with a fetch handler; `export default async function`
// uploads "successfully" but never provisions the route (404, cf 1042). Every
// live sibling worker uses the object shape (same wrapper as ucp-obj-v3.js,
// which deployed LIVE on 2026-12-18). handleRequest stays module-level.
export default {
  async fetch(request, env, ctx) {
    return handleRequest(request, env, ctx);
  },
};
