# NEXT: `feat/webhooks-0.1`

Branch: `feat/webhooks-0.1` (from `origin/main`, which held only README and LICENSE). RFC: hub RFC-0035 (draft hub#93, branch `rfc/webhooks`).

## Done
- Scaffold: synced files copied verbatim from strutvane-tooling `origin/main` `canonical/` (library profile), package.json, changeset (minor), CLAUDE.md, RELEASE-READINESS.md.
- Source: outgoing (catalogue, endpoints per tenant, Standard Webhooks signing, queue delivery with backoff/Retry-After/max attempts, attempt log, auto-disable, rotation with overlap, encrypted secrets, SSRF guard via a package-owned HttpClient with redirects off and response caps), incoming (`createWebhookVerifier`, `verifiedWebhook`, memory and database receipt stores), admin API, screens, commands, schedule, installer.
- Security review (security-reviewer agent): no critical/high. Fixed with regression tests in b09a3b8: idempotent fan-out on PostgreSQL (nested transactions), PATCH re-checks the `create` policy on the resulting draft, deliveries never use the app's `HttpClientToken` (`WebhookHttpClientToken`), fan-out reads every subscribed endpoint, an unreadable secret is retried (not an instant disable), conditional rotation (409), ping limited to one a minute per endpoint, replay-store insert in a nested transaction, `deliver()` fails closed on non-tenant tables, receipt expiry +1 s, installer prints the per-tenant schedule.
- Tests (153, *agent-reported* until the coordinator re-runs): units (Standard Webhooks reference vector, fuzzing), delivery, admin API attacks, SSRF with the real HttpClient and a local receiver, verifier (SQLite + PGlite), tenancy (SQLite scope + PGlite RLS with a runtime role), hardening, installer, provider, type-level. Coverage ~95/90/97/97.
- Follow-up (871e476 and the next commit): per-tenant in-flight cap (`delivery.maxInFlightPerTenant`, deferral with slot hand-off, no job per waiting delivery), endpoint slots with a unique index (cap holds under concurrent creates), `webhook_tenants` so retry/prune visit every tenant (rotating start, 45 s budget, `withoutOverlapping` + `onOneServer`, `webhooks_runs_failed`, stop after 3 failures in a row), lost lock races (deadlock / serialization) treated as "not claimed". A second security review of this delta was done; its medium items are fixed with tests in `test/limits.test.ts`.
- README; RFC-0035 synced with the implementation (hub `rfc/webhooks` 70db7b7).

## RFC-0035 §18 item 1: the client (branch `feat/webhooks-0.1-client`, to be merged into `feat/webhooks-0.1`)
- **Done:**
  - `src/resolver.ts`: c-ares resolver (`dns.promises.Resolver`, one channel per lookup, A + AAAA in parallel, `tries: 1`, timeout min(5 s, `timeoutMs` / 3) plus a hard timer; IPv4 answers first).
  - `src/address.ts`: the package's extra refused addresses (`168.63.129.16`, gap 16), the app's own host (by name; by address when `APP_URL` is a literal), embedded IPv4 in mapped / translated / compatible / NAT64 / 6to4 IPv6 forms, `endpoints.allow` matching (Node's `BlockList`).
  - `src/client.ts`: `createDeliveryClient` (`new HttpClient({ allow, timeoutMs, maxBytes, maxRedirects: 0, resolver })`, built at boot so a bad allow entry stops the boot), `guardResolver` (refused DNS answers → `ssrf_blocked`), `checkTarget` before every attempt (port → `invalid_url`, failed for good, endpoint stays enabled; own host, single-label/internal name, refused literal → `ssrf_blocked`, endpoint disabled).
  - `src/sender.ts`: `checkTarget` first, then the request (`maxRedirects(0)`, `allow`), raced against an attempt deadline of `timeoutMs` (`timeout`), for the package's client and an app-bound one alike.
  - `src/url.ts`: `url_port_not_allowed` and `url_host_not_allowed` on save; single-label and trailing-dot hosts covered; refused literals in every IPv6 form when literals are allowed.
  - `src/settings.ts`: `endpoints.ports` (default `[443]` + 80 with `allowHttp`; 1–20 ports, 1–65535), `endpoints.appHost` (from `app.url`, not a config key), `delivery.maxResponseBytes` 1 MiB default (1 KiB–4 MiB). Config stub updated.
  - `src/provider.ts`: boot warnings for `allowHttp` outside `local` (§16 Q6) and for `NODE_TLS_REJECT_UNAUTHORIZED=0`.
  - `src/service.ts`: one hunk (the attempt limits pass `ports` and `appHost`).
  - Checked: no proxy env vars (the framework's client uses `agent: false`; verified with `NODE_USE_ENV_PROXY=1` + `HTTP_PROXY`), TLS verification left at Node's defaults (SNI and certificate checks against the host name).
  - Tests: `test/client.test.ts` (units, the c-ares resolver against a local DNS server in `test/helpers/dns.ts`, save-time rules, settings, boot warnings), `test/ssrf.test.ts` (real client: extra address in every form through injected and c-ares resolvers, mixed answers, framework forms, a silent nameserver → `dns_failed` within the deadline with nothing sent, an app-bound resolver that never answers → `timeout` at the deadline, ports and host rules at send time).
- **Deviations / notes:** the app's own host is refused by name (and by literal address), not by resolving `APP_URL` on each attempt (a shared CDN address would refuse unrelated receivers). An app-bound client keeps its own resolver: the extra address is then checked in URLs only, and a late answer from that resolver could still connect after the attempt was recorded as `timeout` (documented in README). Save-time issue codes for scheme / internal names stay `insecure_url` / `internal_host` (item 8 renames them).
- **How to verify:** `npx vitest run test/client.test.ts test/ssrf.test.ts`, then the full gate.

## Next
- Gate 3× on the final commit (lane c); PR #1 held until RFC-0035 is accepted.
- Later (not blocking 0.1): a per-endpoint in-flight cap; MySQL and PostgreSQL integration tests for concurrent claims and endpoint creates (CI runs SQLite and PGlite only, which serialize writes).
- Open items from the review are tracked in the private findings file (hub, 2026-12-28 webhooks entry), not here.

## Framework gaps (listed in the RFC too; not copied here)
1. No URL check without sending (the SSRF literal/allow-list checks are internal), so creation-time checks repeat a subset in `src/url.ts`.
2. No conditional bulk update in the ORM (raw `UPDATE … WHERE` through `unsafeRaw`).
3. The tenant-column helper is internal.
4. No way to list tenants (the package keeps its own `webhook_tenants` list instead).
5. No exported safe JSON parser (prototype keys, depth).
6. No form screen type (endpoints are created through the API, not a screen form).
7. Two `TenantRequiredError` classes (matched by name/code).
8. No typed model for internal tables (an untyped cast in `orm.ts`).
9. The sync queue ignores delays (retries wait for `webhooks:retry`).
10. The HttpClient can't report the status when a response exceeds `maxBytes` (a big 2xx counts as a retryable failure).
11. `bus.emit` does not copy the context tenant onto the event (the package falls back to `currentTenant()`).
12. `created_at`/`updated_at` are managed by the ORM and can't be set with `forceCreate` (the tables use their own time columns, from the injected clock).
13. The HttpClient deadline does not cover DNS resolution, and its default resolver (`dns.lookup`) runs on the libuv threadpool (the package passes its own c-ares resolver and races the deadline).
14. No outbox (bridged events are at-most-once).
15. No port allow-list option in the HttpClient (the package checks ports itself, `checkTarget`).
16. The framework's refused set lacks Azure's host agent address 168.63.129.16 (the package adds it, `src/address.ts`); the address classifier is not exported either, so embedded-IPv6 extraction for that address is the package's own.
17. The client pins the first checked address with no fallback to the other family (the package's resolver lists IPv4 first).

## How to verify
- `npm ci` then `npm run ci` (3× green before any PR).
