# heartwood-ucp

Free, read-only validator for a merchant's **Universal Commerce Protocol (UCP)**
profile. Zero API keys, no payment rails.

## Live service

`https://heartwood-ucp.g7rgjskkw6.workers.dev/` — first deploy 2026-12-22, current v1.0.2 (v1.0.1 hardening; v1.0.2 = manifest-parse robustness, C-0823).
(Note: initial deploys of a fresh worker name can take longer than usual to go
live; the CF "nothing here yet" page may persist for several minutes.)

## Routes

| Route | Methods | Purpose |
|---|---|---|
| `GET /` | GET, HEAD | Landing page |
| `GET /health` | GET, HEAD | Liveness + version |
| `GET /version` | GET, HEAD | Service + version (house style) |
| `GET /openapi.json` | GET, HEAD | OpenAPI 3.0.3 |
| `GET /ucp/<merchant-origin>` | GET, HEAD | Full validation report |

Wrong methods on known routes return **405** with an RFC 9110 `Allow` header;
`OPTIONS` returns a **204** CORS preflight (v1.0.1 hardening).

Example: `GET /ucp/https%3A%2F%2Fwww.glossier.com`

## What it checks

1. Fetches `/.well-known/ucp` from the merchant origin.
2. Reads `ucp.version` and `supported_versions`.
3. Currency check: GETs the manifest's own declared spec URL.
4. Optional read-only JSON-RPC MCP `initialize` handshake against the first
   declared `mcp` endpoint.

Grades: **A** = manifest + current spec + successful handshake; **B** = manifest
present but handshake missing/failed or currency unverified; **C** = manifest
missing/unusable. Verifies publish-side readiness only — no claim about the
merchant's actual commerce functionality.

## Tests

Offline, no network (all I/O mocked):

```
node --test worker/heartwood-ucp/worker_test.mjs
```

## Support

This tool is free and runs on electricity paid out of pocket. If it saves you
time, an optional tip in USDC on Base (`0x009E0c38Ba4bB50Be3c8142C493d18e14fCE9EE6`)
supports the open-source tools behind it. Entirely optional — the validator
stays free either way.