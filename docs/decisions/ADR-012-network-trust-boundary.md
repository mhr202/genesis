# ADR-012 — The dashboard's network trust boundary: a pre-authentication Host allowlist

**Status:** accepted · **Date:** 2026-11-06 · **Phase:** 4.9s · **Supersedes nothing.** Builds on [ADR-010](ADR-010-mission-control.md) (dashboard auth token + `/auth` cookie, loopback bind) and is orthogonal to [ADR-002](ADR-002-security-boundary.md) (the agent code-execution boundary). This is a genuinely new decision — neither ADR-010 nor ADR-002 governs which *network identity* may reach the server before authentication.

## Context

ADR-010 gave the dashboard its first access boundary: a 32-byte token, a `/auth?t=…` exchange for an `HttpOnly; SameSite=Strict` cookie, and a loopback bind by default. That boundary answers *"do you hold the token?"* It does **not** answer *"which origin is this request for?"* — and two surfaces are served **before** the token is ever checked: `/site` (the public preview of `company/site/`) and `/auth` itself (which must be reachable without a cookie, since its job is to mint one).

Phase 4.9v Step 1 reproduced the consequence (`docs/audits/evidence/phase49s/step1-reproduction.md`, blocker A-M2 / T3a): with the server bound to loopback, a request carrying **any** `Host` header — a foreign name, no `Host`, a duplicated `Host`, or an `X-Forwarded-Host` spoof — was served `200` on `/site` and `/auth`. This is the classic **DNS-rebinding** exposure: a malicious page the founder visits can rebind its own hostname to `127.0.0.1` and, from the founder's browser, reach the loopback dashboard. The loopback bind stops *other machines*; it does nothing about the founder's *own browser* being turned against the local port. Because `/auth` was reachable this way, an attacker-named origin could even be handed a freshly minted session cookie.

A loopback bind is a network-interface control. DNS-rebinding defeats it at the application layer. The missing control is a check of the request's claimed **host identity**, performed before any content is served or any token exchanged.

## Decision

Add a **pre-authentication network gate** to `dashboard/server.js`: `networkRefusal(req)` (server.js:149-165), evaluated at the very top of the request handler (server.js:312-313) — **before** the `/auth` branch (:317), the `/site` branch (:349), and every protected route. Any refusal returns `403` with no body of substance.

The gate is built from these decisions:

1. **Exact-string `Host` allowlist, no canonicalisation.** `ALLOWED_HOSTS` (server.js:132-136) is a `Set` seeded with the loopback literals and any `GENESIS_ALLOWED_HOSTS` entries. `hostName()` (:140-146) lowercases, strips one trailing dot and the port, and handles IPv6 brackets — then membership is an **exact** test. Alternate IP representations are refused because they are not literal members. An allowlist, not a parser, is the safe primitive here: every added parsing step is added attack surface.
2. **Default-safe on every malformed case.** A duplicated `Host` (counted via `req.rawHeaders`) → refuse; an absent `Host` → refuse; a `Host` not in the allowlist → refuse. The gate fails closed.
3. **Loopback always allowed.** The loopback literals are unconditionally in the allowlist, so adding a `GENESIS_ALLOWED_HOSTS` entry never drops the founder's own `127.0.0.1` access.
4. **`X-Forwarded-Host` only under an explicit opt-in.** It is consulted only when `GENESIS_TRUSTED_PROXY=1` (server.js:139) and, even then, the forwarded name is still filtered through the same allowlist. Default off → the real `Host` governs and a forwarded header is never believed.
5. **`Origin` and `Sec-Fetch-Site` as secondary signals, never the primary defense.** A cross-`Origin` request (when `Origin` is present and not `"null"`) is refused; `Sec-Fetch-Site: cross-site` is refused. These are defense-in-depth: the DNS-rebinding defense rests on the `Host` allowlist, because `Origin` can be absent and must not be assumed present.

## Why not the alternatives

- **Rely on `Origin` alone:** rejected — `Origin` is absent on some requests and cannot be the thing a rebinding defense depends on.
- **Canonicalise hostnames and compare:** rejected — adds parsing surface for no safety gain over an exact-literal set.
- **Do nothing (loopback bind is "enough"):** rejected — it is precisely what DNS-rebinding defeats.

## What was tested (evidence: real-runtime + deterministic-test)

Against a real `dashboard/server.js` child process reached over a socket, with header-level attacks spoken byte-for-byte over `net.connect` (because `fetch()` will not emit a malformed `Host`):

- **Positive:** foreign / missing / duplicate `Host` and an `X-Forwarded-Host` spoof all return `403` on `/site`, `/site/index.html`, and `/auth` — the exact surfaces Step 1 reproduced as `200` (`boundary.json`).
- **Positive controls (not refusing everything):** a genuine loopback request reaches its handler; a configured `GENESIS_ALLOWED_HOSTS` entry is allowed while an unlisted host is refused; loopback is never dropped by adding an allowlist; `X-Forwarded-Host` is believed only under `GENESIS_TRUSTED_PROXY`.
- **Negative control:** neutering the `networkRefusal` call (`netBad` → `null`) in a throwaway copy makes **5** of the 7 counted attack requests served (200/302) on the pre-auth `/site`/`/auth` surfaces and the other **2** fall through to the auth gate (401); all 7 fail the suite's 403 expectation. This proves the `403`s in the main run came from the network gate and not from something downstream (`boundary-negative-control.json`). An anchor-uniqueness guard makes the control exit non-zero rather than silently test nothing after a refactor.

## Limitations (documented, not solved)

- The **non-loopback bind refusal** (server.js:35-40, which requires `GENESIS_ALLOW_NETWORK_BIND=1` because there is no TLS) is a code + README claim; it was **not** exercised at runtime in this milestone (no non-loopback bind was stood up). Deploying behind a real proxy or on a network interface — including TLS termination — is untested here.
- The gate is a host-identity control. It does not add transport encryption; a deployment that widens the bind still needs TLS, which remains out of scope.

## Performance

The gate is a `Set` membership test plus a few header comparisons. Measured against the real server (`scratchpad/perf/measure.mjs`): a rejected foreign-`Host` request has p50 **0.256 ms**, *faster* than a legitimate authenticated request (p50 0.327 ms) because refusal short-circuits before auth and dispatch. The boundary adds **no measurable per-request penalty** to legitimate traffic. See `docs/audits/PHASE-4.9s-REPORT.md` §14.
