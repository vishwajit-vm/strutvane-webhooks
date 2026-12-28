# NEXT: `feat/webhooks-0.1`

Branch: `feat/webhooks-0.1` (from `origin/main`, which held only README and LICENSE). RFC: hub RFC-0035 (draft hub#93, branch `rfc/webhooks`).

## Done
- Scaffold: synced files copied verbatim from strutvane-tooling `origin/main` `canonical/` (library profile), package.json, changeset (minor), CLAUDE.md, RELEASE-READINESS.md.
- Source: outgoing (catalogue, endpoints per tenant, Standard Webhooks signing, queue delivery with backoff/Retry-After/max attempts, attempt log, auto-disable, rotation with overlap, encrypted secrets, SSRF guard via a package-owned HttpClient with redirects off and response caps), incoming (`createWebhookVerifier`, `verifiedWebhook`, memory and database receipt stores), admin API, screens, commands, schedule, installer.
- Security review (security-reviewer agent): no critical/high. Fixed with regression tests in b09a3b8: idempotent fan-out on PostgreSQL (nested transactions), PATCH re-checks the `create` policy on the resulting draft, deliveries never use the app's `HttpClientToken` (`WebhookHttpClientToken`), fan-out reads every subscribed endpoint, an unreadable secret is retried (not an instant disable), conditional rotation (409), ping limited to one a minute per endpoint, replay-store insert in a nested transaction, `deliver()` fails closed on non-tenant tables, receipt expiry +1 s, installer prints the per-tenant schedule.
- Tests (153, *agent-reported* until the coordinator re-runs): units (Standard Webhooks reference vector, fuzzing), delivery, admin API attacks, SSRF with the real HttpClient and a local receiver, verifier (SQLite + PGlite), tenancy (SQLite scope + PGlite RLS with a runtime role), hardening, installer, provider, type-level. Coverage ~95/90/97/97.
- Follow-up (871e476 and the next commit): per-tenant in-flight cap (`delivery.maxInFlightPerTenant`, deferral with slot hand-off, no job per waiting delivery), endpoint slots with a unique index (cap holds under concurrent creates), `webhook_tenants` so retry/prune visit every tenant (rotating start, 45 s budget, `withoutOverlapping` + `onOneServer`, `webhooks_runs_failed`, stop after 3 failures in a row), lost lock races (deadlock / serialization) treated as "not claimed". A second security review of this delta was done; its medium items are fixed with tests in `test/limits.test.ts`.
- README; RFC-0035 synced with the implementation (hub `rfc/webhooks` 70db7b7).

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
13. The HttpClient deadline does not cover DNS resolution.

## How to verify
- `npm ci` then `npm run ci` (3× green before any PR).
