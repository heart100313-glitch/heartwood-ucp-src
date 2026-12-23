// Offline tests for heartwood-ucp v1.0.1 hardening (c10748).
// All I/O mocked via globalThis.fetch; no network. Run: node --test worker_test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import worker, { CONFIG, normalizeOrigin, grade, parseManifest } from "./index.js";

// v1.0.4 (C-0940): default export is the CF object {fetch}; alias for tests.
const handleRequest = (req) => worker.fetch(req, {}, {});

const get = (p) => handleRequest(new Request("https://x.workers.dev" + p));

test("health reports v1.0.4", async () => {
  const r = await get("/health");
  assert.equal(r.status, 200);
  const b = await r.json();
  assert.equal(b.version, "1.0.4");
  assert.equal(CONFIG.version, "1.0.4");
});

test("POST /health -> 405 with Allow header", async () => {
  const r = await handleRequest(new Request("https://x.workers.dev/health", { method: "POST" }));
  assert.equal(r.status, 405);
  assert.equal(r.headers.get("allow"), "GET, HEAD, OPTIONS");
  const b = await r.json();
  assert.equal(b.error, "method-not-allowed");
});

test("DELETE /ucp/some -> 405 with Allow header", async () => {
  const r = await handleRequest(new Request("https://x.workers.dev/ucp/https%3A%2F%2Fexample.com", { method: "DELETE" }));
  assert.equal(r.status, 405);
  assert.equal(r.headers.get("allow"), "GET, HEAD, OPTIONS");
});

test("OPTIONS preflight -> 204 with CORS methods", async () => {
  const r = await handleRequest(new Request("https://x.workers.dev/health", { method: "OPTIONS" }));
  assert.equal(r.status, 204);
  assert.equal(r.headers.get("access-control-allow-methods"), "GET, HEAD, OPTIONS");
});

test("unknown path stays 404 even with wrong method", async () => {
  const r = await handleRequest(new Request("https://x.workers.dev/nope", { method: "POST" }));
  assert.equal(r.status, 404);
  assert.equal(r.headers.get("allow"), null);
});

test("landing carries the K-0295 wallet", async () => {
  const r = await get("/");
  const html = await r.text();
  assert.ok(html.includes("0x009E0c38Ba4bB50Be3c8142C493d18e14fCE9EE6"));
});

test("parseManifest: array body -> null, never throws (C-0823)", () => {
  assert.equal(parseManifest([{ ucp: {} }]), null);
  assert.equal(parseManifest(null), null);
  assert.equal(parseManifest("str"), null);
  assert.equal(parseManifest({ ucp: { version: "2026-08-25" } }).version, "2026-08-25");
});

test("array-valued manifest -> honest C report, no crash (C-0823)", async () => {
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    if (String(url).endsWith("/.well-known/ucp")) {
      return new Response(JSON.stringify([{ weird: true }]), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    throw new Error("unexpected fetch to " + url);
  };
  try {
    const r = await get("/ucp/https%3A%2F%2Fexample.com");
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.manifest.present, false);
    assert.equal(j.verdict.grade, "C");
  } finally {
    globalThis.fetch = orig;
  }
});

test("normalizeOrigin sanity", () => {
  assert.equal(normalizeOrigin("https://a.example.com/path"), "https://a.example.com");
  assert.equal(normalizeOrigin("b.example.com"), "https://b.example.com");
  assert.equal(normalizeOrigin(""), null);
});

test("grade C on missing manifest", () => {
  const g = grade(false, null, null, null);
  assert.equal(g.grade, "C");
});

test("GET /ucp/<bad> -> 400 without touching fetch", async () => {
  const r = await get("/ucp/%00");
  assert.equal(r.status, 400);
});


// v1.0.3 (C-0894): /version route (house style) + malformed-manifest honesty.

test("GET /version reports service + version", async () => {
  const r = await get("/version");
  assert.equal(r.status, 200);
  const b = await r.json();
  assert.equal(b.service, "heartwood-ucp");
  assert.equal(b.version, CONFIG.version);
});

test("POST /version -> 405 with Allow header", async () => {
  const r = await handleRequest(new Request("https://x.workers.dev/version", { method: "POST" }));
  assert.equal(r.status, 405);
  assert.equal(r.headers.get("allow"), "GET, HEAD, OPTIONS");
});

test("manifest with invalid JSON -> honest C verdict, no throw", async () => {
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes("/.well-known/ucp")) {
      return new Response("<html>not json at all {{{</html>", {
        status: 200,
        headers: { "Content-Type": "text/html" },
      });
    }
    throw new Error("unexpected fetch to " + url);
  };
  try {
    const r = await get("/ucp/https%3A%2F%2Fexample.com");
    assert.equal(r.status, 200);
    const b = await r.json();
    assert.equal(b.verdict.grade, "C");
    assert.equal(b.manifest.error, "manifest-json-unparseable");
  } finally {
    globalThis.fetch = orig;
  }
});
