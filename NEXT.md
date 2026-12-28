# NEXT: `feat/webhooks-0.1`

Branch: `feat/webhooks-0.1` (from `origin/main`, which held only README and LICENSE). RFC: hub RFC-0035 (draft hub#93, branch `rfc/webhooks`).

## Done
- Scaffold: synced files copied verbatim from strutvane-tooling `origin/main` `canonical/` (library profile), package.json, changeset (minor), CLAUDE.md, RELEASE-READINESS.md.
- Source: outgoing (catalogue, endpoints per tenant, Standard Webhooks signing, queue delivery with backoff/Retry-After/max attempts, attempt log, auto-disable, rotation with overlap, encrypted secrets, SSRF guard via the framework HttpClient with redirects off and response caps), incoming (`createWebhookVerifier`, `verifiedWebhook`, memory and database receipt stores), admin API, screens, commands, schedule, installer.
- Tests (141, *agent-reported* until the coordinator re-runs): units (Standard Webhooks reference vector, fuzzing), delivery, admin API attacks, SSRF with the real HttpClient and a local receiver, verifier (SQLite + PGlite), tenancy (SQLite scope + PGlite RLS with a runtime role), installer, provider, type-level. Coverage ~95/90/97/97.
- README.

## Next
- Gate 3× (lane c), security review, fix findings with tests, gate 3× again, PR (held until RFC-0035 is accepted).
- RFC-0035: sync with the implementation (enabled = `disabled_reason IS NULL`, `verifiedWebhook`, tenant-led indexes, own-event loop guard, hashed non-UUID event ids, `secret_unreadable`, receipts-only prune in tenancy, `response_too_large` retryable, `webhooks.manage` screen permission, context tenant for bus events, `registered_at`/`changed_at`/`queued_at` columns).

## Framework gaps (listed in the RFC too; not copied here)
1. No URL check without sending (the SSRF literal/allow-list checks are internal), so creation-time checks repeat a subset in `src/url.ts`.
2. No conditional bulk update in the ORM (raw `UPDATE … WHERE` through `unsafeRaw`).
3. The tenant-column helper is internal.
4. No way to list tenants (per-tenant scheduling is the app's job).
5. No exported safe JSON parser (prototype keys, depth).
6. No form screen type (endpoints are created through the API, not a screen form).
7. Two `TenantRequiredError` classes (matched by name/code).
8. No typed model for internal tables (an untyped cast in `orm.ts`).
9. The sync queue ignores delays (retries wait for `webhooks:retry`).
10. The HttpClient can't report the status when a response exceeds `maxBytes` (a big 2xx counts as a retryable failure).
11. `bus.emit` does not copy the context tenant onto the event (the package falls back to `currentTenant()`).
12. `created_at`/`updated_at` are managed by the ORM and can't be set with `forceCreate` (the tables use their own time columns, from the injected clock).

## How to verify
- `npm ci` then `npm run ci` (3× green before any PR).
