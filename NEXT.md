# NEXT: `feat/webhooks-0.1`

Branch: `feat/webhooks-0.1` (from `origin/main`, which held only README and LICENSE). RFC: hub RFC-0035, **accepted** in hub#93 (decision #167, merge 7404ccd); §18 lists 11 package follow-ups, all done on this branch (items 1–7 below, then 8–11).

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

## RFC-0035 §18 items 2–4 (on `feat/webhooks-0.1`)

### Item 2: per-event permissions (§3 `permission`, §8 `event_not_permitted`)
- **Done:** catalogue key `permission` (`src/settings.ts`: `a.b` names, never `*`, ≤ 128 chars). `WebhookService.notPermitted(actor, events)` / `catalogue(actor)` ask `PermissionProvider.can(actor, permission)` through `PermissionProviderToken` (resolved per call in `src/provider.ts`), memoised per permission per request; no provider, a refusal or a throw all deny (a throw logs a warning). `src/http/handlers.ts`: create checks every event after the policy's `create` (403 first, then 422), PATCH checks only the events it adds; `GET /events` is filtered. Issue `event_not_permitted` in `src/errors.ts`. The policy stub calls `create` a tenant-wide data-export power and recommends `permission`; README "Who may manage endpoints".
- **Tests:** `test/permissions.test.ts` (filtered catalogue, create and PATCH refusals with issue paths, no provider, a throwing provider, 403 before 422, settings validation).

### Item 3: bridge semantics (§3)
- **Done:**
  - at-most-once wording for bus events (README, `src/service.ts` and `src/provider.ts` TSDoc, config stub); `send()` inside the app's transaction is the guaranteed path (README example uses the framework's `transaction()`).
  - Message ids (`src/names.ts` `messageIdFor`): `msg_` + hex for a canonical UUID only, else `msg_` + the first 32 hex digits of SHA-256. Bridged events use `idempotencyKey`, falling back to `id`.
  - `send(event, payload, { idempotencyKey?, tenantId?, occurredAt? })`: a fresh UUIDv7 id without a key; `tenantId` (ignored without tenancy) switches with `runWithTenant` only outside a tenant and outside a transaction, else `webhooks_tenant_required`.
  - Tenant rule: catalogue key `tenant: 'event' | 'context'` (default `'event'`); a mismatch warns (event name only) and skips; no tenant in a tenancy app skips at debug level; a malformed `tenantId` warns and skips; a switch inside an open transaction warns and skips.
  - Model events (`src/payload.ts`): `{ id: key }` without `fields`; with `fields`, the picked record plus `changed` filtered to `fields` plus `soft`.
  - Per-process subscription cache (`#subscribes`: 30 s TTL, at most 10,000 tenants, cleared by this process's endpoint writes and auto-disable; a generation counter stops a lookup that raced a write from re-caching stale data). Used by the bridge only, never by `send()`.
  - The listener logs a warning over 50 ms and catches its errors (name and code only).
- **Tests:** `test/bridge.test.ts` (ids from keys, UUIDv7 ids, `tenantId` switch and refusals, rollback with `transaction()`, the tenant rule in both modes, real ORM create/update/delete events, the cache with a write from "another process", the budget warning, a caught listener error); `test/units.test.ts` (non-UUID 32-hex keys are hashed, `isTenantId`, `changed`/`soft`, payload type checks); `test/tenancy.test.ts` (bus events need `tenantId`).

### Item 4: dispatch (§6.1 step 2, §6.6 "At creation", §10)
- **Done:** `#enqueue` counts the tenant's in-flight (live claims plus due, non-deferred pending rows; `store.inFlight`) inside the insert transaction and dispatches jobs only for the free capacity; the rest are inserted with `deferred_at` set and `next_attempt_at` 60–120 s ahead, and handed on by `takeDeferred` / `#handOff` as attempts finish (the sweep stays the backstop). `SendResult.deferred` reports them. Applies only when the job queue holds delays (on `sync` or with no queue, sends are inline and sequential and the claim-time cap governs). Default `delivery.queue` is `'webhooks'` (`DEFAULT_QUEUE`). Jobs are `defineJob<DeliveryJobData>` with payload `{ deliveryId }` or `{ deliveryId, tenantId }`; `runDeliveryJob` validates it, refuses a payload tenant that differs from the one the queue restored, and runs the delivery inside `runWithTenant`.
- **Tests:** `test/limits.test.ts` (a 30-event burst with the recording `queuedService`: queue never above the cap, the rest deferred, drained oldest first by hand-off; queued jobs meeting a full cap; the sweep queues at most a cap); `test/dispatch.test.ts` (the framework queue manager over a recording `MemoryQueueDriver`: queue name `webhooks`, ids-only payloads with no URL/body/secret, delivery inside the job's tenant on SQLite and PGlite with RLS, a 12-event burst; `runDeliveryJob` edge cases). The test helper gained a `config` option for other config files.

### Deviations from the RFC (items 2–4)
- The creation cap counts due pending rows as in flight so back-to-back bursts don't stack jobs; like the claim-time cap it is exact on SQLite and approximate under concurrent writers on PostgreSQL/MySQL.
- `send()` also accepts `occurredAt` (used by the bridge for the event's timestamp).
- `changed` and `soft` are reserved names in model-event data (a model column called `changed` or `soft` is overwritten by the metadata when listed in `fields`).

### How to verify (items 2–4)
- `npx vitest run test/permissions.test.ts test/bridge.test.ts test/dispatch.test.ts test/limits.test.ts test/tenancy.test.ts test/units.test.ts`, then the full gate.

## RFC-0035 §18 items 5–7 (on `feat/webhooks-0.1`)

### Item 5: storage (§4, §6.7, §10)
- **Done:** the migration adds deliveries `(tenant, status, claimed_until)` and `(tenant, endpoint_id, id)` and keeps the earlier indexes. Endpoints get `uuid` (string 36, NOT NULL); `slot` stays an integer NOT NULL; deliveries get `series_start`; `webhook_tenants` gets `next_due_at` (bigint, nullable, indexed). Every unique index has a fixed name (`src/names.ts`: `ENDPOINT_SLOT_INDEX`, `ENDPOINT_UUID_INDEX`, `DELIVERY_MESSAGE_INDEX`, `ATTEMPT_NUMBER_INDEX`, `RECEIPT_INDEX`, `TENANT_KEY_INDEX`).
- `isUniqueViolationOn(error, index, tenantColumn?)` (`src/errors.ts`) needs the engine's code **and** the index on the same error in the `cause` chain:
  - codes: PG `23505`, MySQL `ER_DUP_ENTRY` / errno 1062, SQLite `SQLITE_CONSTRAINT_UNIQUE` / extended code 2067;
  - index: the PG `constraint` name, the MySQL `for key '…'` name, or the SQLite `UNIQUE constraint failed:` column list (exact, the tenant column left out).
  - Used for the endpoint slot, the delivery `(endpoint_id, message_id)`, the attempt number, receipts and `webhook_tenants`. Any other duplicate is rethrown.
- `next_due_at`:
  - lowered to `MIN(existing, due)` (`store.markDue`) in the same transaction as every delivery insert (`#enqueue`), reschedule (`finish` when pending), deferral (`defer`), hand-off (`takeDeferred`) and manual retry (`requeue`);
  - reset by each sweep (`store.settleDue`: locks the tenant row, then takes the earliest pending `next_attempt_at` or live `claimed_until`, or clears it).
- `webhooks:retry` without `--tenant` visits only `dueTenants(now)`; prune and reseal visit every tenant in id order. Every `tenant_key` is checked as a UUID before `runWithTenant`.
- Prune and reseal follow RFC-0029 §8.3: the first failure stops the run, and the command warns with the last finished tenant and `--resume-after=<uuid>` (also in the `webhooks_runs_failed` problem). Retry stays an availability sweep: log, continue, fail with `webhooks_runs_failed`, stop after 3 failures in a row.
- **Tests:**
  - `test/schema.test.ts`: the shape read back from `pragma_*` / `pg_index`, with and without tenancy; real driver errors on SQLite and PGlite; MySQL / better-sqlite3 shapes; the store settling a slot race but rethrowing a uuid duplicate.
  - `test/maintenance.test.ts`: marks on both engines (PGlite as the runtime role), a rolled-back send leaving no mark, a live claim kept marked, retry skipping an unmarked tenant, `--resume-after` refusals, stop at the first failing tenant.
  - `test/limits.test.ts`: due-only retry, prune resume.

### Item 6: secrets (§5.3)
- **Done:**
  - Secrets are sealed under `webhooks.endpoint-secret:<endpoint uuid>` (`secretPurpose`, `SecretBox.seal/open(value, uuid)`). The uuid is a UUIDv7 from the framework id generator (`ids()`), lower-cased.
  - `rotateSecret(id, { keepPrevious }, actor)`; `POST …/rotate` takes an optional JSON body `{ "keepPrevious": boolean }` (`checkRotate`: unknown members `unknown_key`, wrong type `invalid_type`, both 422; other media types 415 from the framework).
  - `node strut webhooks:reseal [--tenant] [--resume-after]` seals the current and previous secrets again with the current key, page by page (`RESEAL_PAGE`). The write is conditional (a concurrent rotation wins and is counted as `changed`) and leaves `changed_at` alone. Output goes only through `ctx.out` and the logger.
  - Audit lines `webhooks: audit` through the framework logger for `endpoint.created`, `secret_rotated`, `deleted`, `url_changed`, `events_changed`, `enabled` and `disabled`, with `{ action, endpoint: uuid, actor: id | null, tenant? }`, never the URL or a secret.
- **Note for item 8:** `webhook_endpoints.uuid` exists (string 36, unique per tenant as `webhook_endpoints_uuid_unique`, UUIDv7). It is not yet in the views, routes or problem details; HTTP still uses the numeric id. Deliveries have no uuid column yet.
- **Tests:** `test/secrets.test.ts` (purpose binding with a sealed value moved to another row, UUIDv7 shape, HTTP rotate with and without `keepPrevious`, strict bodies, the audit sequence with no URL or secret anywhere in the log, a null actor from app code); `test/maintenance.test.ts` (reseal after an `APP_KEY` rotation, then signing with the new key alone, idempotent; unreadable values counted by uuid and kept; expired previous cleared; previous-only unreadable; a lost race); `test/delivery.test.ts` (the purpose on the stored value).

### Item 7: disable rule, manual retry, 3xx (§6.2, §6.4, §8)
- **Done:**
  - Disable rule: an endpoint is disabled when `consecutive_failures >= endpoints.disableAfterFailures` (30) **and** at least `endpoints.disableAfterHours` (new: default 24, 1–720) have passed since `max(last_success_at, registered_at)`. `secret_unreadable` uses the same rule.
  - Manual retry (`store.requeue`): `series_start = attempts`, `next_attempt_at = now`. `#settle` counts the limit and the backoff step from `attempt - series_start`, so attempt numbers continue.
  - 3xx: the framework client (`maxRedirects: 0`) throws `too_many_redirects` for 301/302/303/307/308 with a `Location` header, so the attempt keeps a null status code. Any other 3xx comes back as a response and is `http_status` with its code. Both are retried. The existing verdicts already did this; it is now tested and documented (`src/retry.ts`).
- **Tests:** `test/disable.test.ts` (10 failures within an hour stay enabled; just before and just past 24 h; the window counted from the last success; too few failures past the window; unreadable secret; setting validation; a new series with attempts 3 and 4 and a restarted backoff; due at once); `test/ssrf.test.ts` (302 with Location, then 307 without and 300 with Location, on a real server).

### Deviations from the RFC (items 5–7)
- The unique indexes now have explicit names (needed to match them by name on every engine). Like every unique in a tenant table, `uuid` is unique per tenant, not globally (it is a UUIDv7, so a clash is not expected).
- A claim doesn't lower `next_due_at`; instead `settleDue` keeps a live claim's `claimed_until` as due, so a crashed worker's row is taken over.
- Reseal clears an expired previous secret, and leaves an unreadable value untouched (counted, with a warning naming the endpoint uuid; the fix is a rotation).
- Prune deletes the receipts (a global table) before visiting tenants.
- A malformed `tenant_key` counts as a failure: retry goes on with the others, while prune and reseal stop.
- An extra audit action, `endpoint.events_changed`.
- After a re-enable, the disable window still counts from the old `last_success_at` (the RFC's rule, read literally), so an endpoint that is still failing can be disabled again after `disableAfterFailures` more failures.
- A 300 or 304 with `Location` is `http_status` (the client follows, and so refuses, only the redirect codes).
- `settleDue` concurrency is exercised only on engines that serialize writes (SQLite, PGlite); the design (the tenant row lock, then fresh MIN statements) still needs a test on real PostgreSQL/MySQL.

### How to verify (items 5–7)
- `npx vitest run test/schema.test.ts test/maintenance.test.ts test/secrets.test.ts test/disable.test.ts test/ssrf.test.ts test/limits.test.ts test/delivery.test.ts`, then the full gate.

## RFC-0035 §18 items 8–11 (on `feat/webhooks-0.1`, 2026-12-29)

### Item 8: public ids, list shape, problem statuses, issue codes (§4, §8)
- **Done:** deliveries get `uuid` (string 36, NOT NULL, UUIDv7 from `ids()`, unique per tenant as `webhook_deliveries_uuid_unique`, `DELIVERY_UUID_INDEX`). `EndpointView.id` / `DeliveryView.id` / `DeliveryView.endpointId` are the public ids; so are the ping payload's `endpointId` and the `webhooks.endpoint.disabled` event's `endpointId`. Every route `{id}`, the `endpoint` filter and the list cursors take a public id (`publicId()` in `src/names.ts`, any case, stored lower-case); a malformed one (an auto-increment id included) is `400 webhooks_invalid_query` before any lookup. A cursor is the last row's uuid, resolved to the internal id in the current tenant (`anchor()` in `src/store.ts`); a cursor whose row is gone or belongs to another team is the same 400. The service's public methods (`findEndpoint`, `updateEndpoint`, `rotateSecret`, `deleteEndpoint`, `ping`, `findDelivery`, `listDeliveries`, `retryDelivery`) take public ids; `deliver(id)` and the job payload keep the internal delivery id (never shown). `ListResult` was already in place. Issue codes renamed to §8: `url_scheme_not_allowed`, `url_host_not_allowed` (with `params.reason`: `ip_literal`, `internal_name`, `refused_address`), `event_not_listed`, `too_many_events`. The problem catalog's statuses are pinned to §8 by a test.
- **Tests:** `test/http.test.ts` (UUIDv7 ids, upper case accepted, uuid cursors, stale/foreign cursor 400, malformed ids 400, auto-increment ids in filters 400, ping payload id), `test/units.test.ts` (catalog statuses, issue codes, `params.reason`, `publicId`), `test/schema.test.ts` (the new unique index and NOT NULL), the other suites moved to public ids (`publicIds` / `publicIdOf` / `MISSING_ID` in `test/helpers/app.ts`).

### Item 9: screens and retention (§9, §10)
- **Done:** config keys `uiPath` (default `/webhooks`, 1–4 lowercase segments) and `permissions.view` (default `webhooks.view`, a permission name, never `*`); `webhookScreens({ path, uiPath, permission, policies, tenancy })` registers both screens through `ScreenRegistryToken.for('@strutvane/webhooks')` at `uiPath` and `uiPath/deliveries` (the old `webhooks.manage` constant is gone). `payloadRetentionDays` (default 7, 1 to `retentionDays`; capped at `retentionDays` when that is shorter): `webhooks:prune` nulls the payload of finished deliveries after it (`payload` is now nullable); the command reports `payloads`. A delivery without its payload is refused for retry (409) and never sent. `delivery.maxResponseBytes` 1 MiB was done in item 1. Config stub lists the new keys.
- **Tests:** `test/provider.test.ts` (the real manifest at `/.well-known/strutvane.json` with a PermissionProvider: custom `uiPath` and permission, defaults, no screens without routes), `test/delivery.test.ts` (payloads nulled after the window, pending kept, idempotent, retry refused), `test/units.test.ts` (defaults and bounds).

### Item 10: installer (§10)
- **Done:** the provider was already listed in `bootstrap/providers.ts` (now tested). New `src/install/clash.ts`: before anything is staged the installer scans `database/migrations/` and `app/models/` (schema calls, `Model()`, `CREATE TABLE`) for any of the five table names and refuses with `WebhooksInstallError` `webhooks.install.table_clash` (names every clash and the fix); an unreadable folder or file, a dangling link or a folder past `MAX_DEPTH` refuses with `webhooks.install.scan_failed`. Links and junctions are followed, each real folder once. Its own migration is skipped. The devkit wraps the error in a `DevkitError` (cause = ours). Same scan as `@strutvane/settings` (framework gap 23).
- **Tests:** `test/installer.test.ts` (each declaration form, nothing written on refusal, several clashes named, columns and non-source files ignored, idempotent re-install, unreadable folder, a linked folder, a link loop, too deep).

### Item 11: MySQL (§15)
- **Done:** README "Databases": MySQL and MariaDB are not supported in 0.1 (no real-server run in CI for the claim statements, the in-flight count and the slot race). No code change.

### Deviations from the RFC (items 8–11 and the review fixes)
- A list cursor whose row was deleted or pruned since is a 400 (start again), not a silent restart.
- Per-event `permission` also applies to a PATCH that changes the URL (all of the endpoint's events), to `POST /deliveries/{id}/retry` (403) and to a delivery's payload (`payload: null`, `payloadHidden: true`); RFC §3 names only create and adding events. Hub RFC follow-up: amend §3.
- Before every attempt `http:` needs `allowHttp` and an IP literal needs `allowIpLiterals` (the RFC re-applies only the address rules).
- `endpoints.allow` wildcards must keep two labels (`*.hooks.example.com`).
- The ping limit is a `last_ping_at` column on the endpoint (as §8 says), written conditionally.
- With a real queue the sweep re-queues only deliveries overdue by more than `timeoutMs` + 60 s, at most a cap's worth per run.
- The migration declares `endpoint_id` / `delivery_id` as plain `bigInteger` without foreign keys (§4 says constrained, cascade); deletes are explicit statements. Hub RFC follow-up: amend §4, or add the keys (with tenancy, composite) before 0.1.0.
- MySQL is documented as unsupported in 0.1 (the RFC's alternative to a CI run).

### Security review of the delta since 4562ef3 (security-reviewer agent, 2026-12-29)
- 0 critical, 0 high, 1 medium, 7 low, 5 info. The medium and every low are fixed with regression tests (84257ba, af961f4 and the commits before them); the info items are design notes, kept with the review's details in the private findings file (hub, 2026-12-29 webhooks entry), not here.

## Next
- Coordinator gate 3× on the final commit; then the PR #1 body and CI (macOS re-runs if cancelled with 0 steps). Don't merge without the lead.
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
11. `bus.emit` does not copy the context tenant onto the event (the package delivers only events with `tenantId`, unless the catalogue entry says `tenant: 'context'`).
12. `created_at`/`updated_at` are managed by the ORM and can't be set with `forceCreate` (the tables use their own time columns, from the injected clock).
13. The HttpClient deadline does not cover DNS resolution, and its default resolver (`dns.lookup`) runs on the libuv threadpool (the package passes its own c-ares resolver and races the deadline).
14. No outbox (bridged events are at-most-once).
15. No port allow-list option in the HttpClient (the package checks ports itself, `checkTarget`).
16. The framework's refused set lacks Azure's host agent address 168.63.129.16 (the package adds it, `src/address.ts`); the address classifier is not exported either, so embedded-IPv6 extraction for that address is the package's own.
17. The client pins the first checked address with no fallback to the other family (the package's resolver lists IPv4 first).
18. Model events have a payload type (`ModelEventPayload`) but no marker or runtime guard, so the package tells them from custom payloads by shape (`isModelPayload`).
19. No supported way to ask the queue how many jobs of a kind a tenant has waiting, so the creation cap counts the package's own rows (in-flight claims and due pending deliveries) instead.
20. `UniqueViolationError` names the table and columns but not the index, so the package matches the driver error in its `cause` (`isUniqueViolationOn`) to tell one unique index from another.
21. The encrypter can't say which key opened a value, so `webhooks:reseal` re-seals every secret on every run.
22. The container refuses to rebind a token once it has been resolved, so tests that rotate `APP_KEY` mid-test bind a switchable encrypter before boot.
23. The devkit has no table-name clash scan for installers, so `src/install/clash.ts` repeats the one `@strutvane/settings` uses (add-ons can't share code); it belongs in `@strutvane/framework/devkit`.

## How to verify
- `npm ci` then `npm run ci` (3× green before any PR).
