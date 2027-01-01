# @strutvane/webhooks

[![npm](https://img.shields.io/npm/v/@strutvane/webhooks)](https://www.npmjs.com/package/@strutvane/webhooks)

**npm:** [`@strutvane/webhooks`](https://www.npmjs.com/package/@strutvane/webhooks) · **Changelog:** [CHANGELOG.md](CHANGELOG.md) · **Docs:** [strutvane-docs.vercel.app](https://strutvane-docs.vercel.app/)

Signed outgoing webhooks and verified incoming webhooks for [Strutvane](https://github.com/vishwajit-vm/strutvane) apps, following the [Standard Webhooks 1.0.0](https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md) specification (read 2026-12-28). It plays the part of spatie/laravel-webhook-server plus laravel-webhook-client.

> **Status:** 0.1.0 is released on npm; changes are listed in the [CHANGELOG](CHANGELOG.md). Design: hub [RFC-0035](https://github.com/vishwajit-vm/strutvane/blob/main/docs/rfcs/0035-webhooks.md) (accepted).

| | |
|---|---|
| Package | `@strutvane/webhooks` |
| Needs | `@strutvane/framework` ^0.5.0 || ^0.6.0 || ^0.7.0 || ^0.8.0 (peer) |
| License | MIT © Vishwajit Mall |

## What it does

- **Endpoints per team.** Each team (tenant) registers HTTPS endpoints and subscribes them to events from a catalogue you define in `config/webhooks.ts`. Nothing outside the catalogue is ever sent.
- **Signed requests.** Every request carries `webhook-id`, `webhook-timestamp` and `webhook-signature` (`v1,` HMAC-SHA256 over `id.timestamp.body`), so receivers can use any Standard Webhooks library.
- **Delivery through the queue.** Retries back off (5 s, 5 min, 30 min, 2 h, 5 h, 10 h, 14 h, 20 h, 24 h, with jitter), honour `Retry-After` on 429/502/503/504, stop after `maxAttempts`, and every attempt is logged (status, duration, error code; never the response body). A `3xx` is a retried failure, never followed: with a `Location` header the attempt records `too_many_redirects` and no status code, without one `http_status` with the code. A manual retry (`POST …/deliveries/{id}/retry`) gives a failed or cancelled delivery a new series of `maxAttempts`, due at once (attempt numbers continue, the backoff starts over).
- **Endpoints switch themselves off** after `410 Gone`, when the address turns out to be internal, or after `endpoints.disableAfterFailures` failures in a row (30) **once** `endpoints.disableAfterHours` (24) have also passed since the last success (or since it was registered), so a short outage at a busy endpoint never disables it. An event `webhooks.endpoint.disabled` is emitted.
- **Secret rotation with overlap.** The old secret is still sent next to the new one for `overlapHours` (default 24), so receivers can switch without dropping a message; `POST …/rotate` with `{ "keepPrevious": false }` revokes it at once (a leaked secret). Secrets are stored encrypted with the app key, bound to their endpoint (a sealed value copied to another row doesn't open there), and shown only once. After an `APP_KEY` rotation, run `node strut webhooks:reseal`.
- **Audit log.** Creating, rotating, deleting, changing the URL or events, and enabling or disabling an endpoint each log one line (`webhooks: audit`, `action`, the endpoint's uuid, the actor's id, the team), never the URL or a secret.
- **SSRF guard.** URLs must be HTTPS on an allowed port, without credentials or IP literals, with a host name of at least two labels. At every attempt the host is resolved again and private, loopback, link-local, metadata and CGNAT addresses are refused (the framework's `HttpClient`, with the address pinned), plus Azure's host agent address and the app's own host. Redirects are never followed; responses are capped in size and the whole attempt in time. Deliveries use the package's own client (`WebhookHttpClientToken`), never the app's `HttpClientToken`, so hosts the app allows for its own integrations stay out of reach of teams' endpoints. See [SSRF protection](#ssrf-protection).
- **Incoming verification.** `verifiedWebhook('billing', handler)` checks the signature in constant time, the timestamp tolerance (5 minutes) and the body size, and refuses replays of a message id.
- **Admin API and screens.** `/api/_webhooks/*` (endpoints, deliveries, events, rotate, ping, retry) and two screens for `@strutvane/ui`. Endpoints and deliveries are addressed by public UUIDv7 ids (in URLs, filters and list cursors), never by their auto-increment ids, so the API never shows how many rows a team or the app has.
- **Payload retention.** Finished deliveries keep their payload (the signed body, which may hold customer data) for `payloadRetentionDays` (7), then `webhooks:prune` nulls it; the log row stays until `retentionDays` (30). A delivery without its payload can't be retried.

## Install

```bash
npm install @strutvane/webhooks
node strut install:webhooks
node strut migrate
```

The installer writes `config/webhooks.ts`, `app/policies/webhook-endpoint.policy.ts` (denies everyone until you say who) and the migration, and lists `WebhooksServiceProvider` in `bootstrap/providers.ts` and `webhooks` in `config/index.ts`. It first checks that the package's table names (`webhook_endpoints`, `webhook_deliveries`, `webhook_attempts`, `webhook_receipts`, `webhook_tenants`) are free: if a migration or model in `database/migrations/` or `app/models/` already declares one, it refuses (`webhooks.install.table_clash`, naming the file) and changes nothing. Rename your table, then install again. A folder it can't read refuses the install too. Run a queue worker (`node strut queue:work`) and the scheduler: `webhooks:retry` runs every minute (it also sends retries when the queue connection is `sync`, which ignores delays).

## Sending

List the events teams may subscribe to:

```ts
// config/webhooks.ts
export default defineConfig(() => ({
  events: {
    'invoice.paid': { description: 'An invoice was paid', fields: ['id', 'total', 'currency'] },
    'post.created': { description: 'A post was published', fields: ['id', 'title'] },
  },
}))
```

**Guaranteed delivery: call `send()` inside the transaction that makes the change.** The deliveries are rows written in that transaction, so they commit (and their jobs go out) with your change, or roll back with it:

```ts
import { transaction } from '@strutvane/framework/database'
import { webhooks } from '@strutvane/webhooks'

await transaction(async () => {
  await invoice.save()
  await webhooks().send(
    'invoice.paid',
    { id: invoice.id, total: invoice.total },
    { idempotencyKey: `invoice-paid:${invoice.id}` },
  )
})
```

- `idempotencyKey` makes a retry of your code safe: the same key never creates two deliveries per endpoint. The message id (`webhook-id`) comes from it: `msg_` plus its hex when it is a UUID, otherwise `msg_` plus the first 32 hex digits of its SHA-256. Without a key every call gets a fresh UUIDv7 id.
- With tenancy, `send()` runs in the current team. Outside one (a job, a command), pass `{ tenantId }`; without it, or with a malformed id, or one that differs from the current team, it throws `webhooks_tenant_required`. Switching teams is refused while a transaction is open, because the transaction's connection keeps the team it began with.

**Events from the event bus are sent too, but at most once.** Any listed event emitted on the event bus (including model events such as `post.created`) is sent to the subscribed endpoints without code of yours, after the emit. If the process stops between the change and the listener (a crash, a deploy), that event is not sent: the framework has no outbox yet. Use `send()` where a lost webhook matters.

- The message id comes from the event's `idempotencyKey`, or its `id` when it has none, so an emitter that retries with the same key creates no second delivery.
- **Which team:** an event is delivered only to the team its `tenantId` names. Emit with `{ tenantId }`, or set `tenant: 'context'` on the catalogue entry to also accept the team the emitting code runs in. When `tenantId` and the current team differ, the event is not sent and a warning is logged (event name only); with tenancy on, an event with no team is not sent (logged at debug level). Model events carry their team.
- **What a model event sends:** only the record's `id` unless you list `fields`. With `fields`, the record's listed columns, plus `changed` (the listed columns among those that changed, on updates) and `soft` (on deletes). The names `changed` and `soft` are reserved in model-event data.
- **Cost:** each process remembers, per team, which events have a subscribed endpoint for up to 30 seconds (cleared when that process creates, changes or deletes an endpoint), so a team without subscriptions costs no query per event. A subscription made by another process can take up to 30 seconds to receive bus events. A listener that takes over 50 ms logs a warning; listener errors are caught and logged with their name and code only, never thrown at the emitter.

Each team may have at most `delivery.maxInFlightPerTenant` attempts in flight (default 10 with tenancy; no limit without, unless you set one). A send queues jobs only for the team's free slots; the other deliveries are stored deferred, never dropped, so a burst of 10,000 events puts at most a cap's worth of jobs on the queue. Each finished attempt hands its slot to the team's oldest waiting delivery, and `webhooks:retry` is the backstop (it queues at most a cap's worth per team and run). So one team's slow receivers can't hold every worker, and a big backlog doesn't flood the queue. The cap is exact on SQLite and close on PostgreSQL (a burst of simultaneous claims can pass it by a few). There is no per-endpoint cap yet: inside one team, one slow endpoint can use the team's whole budget.

The endpoint cap (`endpoints.maxPerTenant`) holds even when endpoints are created at the same moment: each endpoint takes a numbered slot under a unique index. If you lower the cap, endpoints a team already has above it are kept.

Use a real queue connection in production. Delivery jobs go to their own queue, `webhooks` (`delivery.queue`, optionally `delivery.connection`), so run a worker for it: `node strut queue:work --queue=webhooks`. A job holds only `{ deliveryId, tenantId }`: the body, URL and secret stay in the database, and the worker sends inside that team. With `sync`, each delivery runs inside the request that emitted the event (holding it for up to `timeoutMs` per endpoint), and retries wait for `webhooks:retry`.

## SSRF protection

Endpoint URLs come from your teams, so the package treats every delivery as a request to an untrusted address.

**When a URL is saved** (`POST`/`PATCH /endpoints`), it is refused with a validation issue when:

- the scheme is not `https:` (`http:` only with `endpoints.allowHttp`), or the URL has a user name, password or fragment, or is longer than 2,048 characters;
- the port (explicit, or 443 / 80 by scheme) is not in `endpoints.ports` (`url_port_not_allowed`);
- the host is a single label (`intranet`; one trailing dot is removed first, so `intranet.` too), has an empty label (`a..example.com`, `intranet..`), or is a name that only means this machine or network (`localhost`, `*.localhost`, `*.local`, `*.internal`, `*.home.arpa`), unless `endpoints.allow` lists it (a name with an empty label is refused even then);
- the host is an IP literal, unless `endpoints.allowIpLiterals`; even then Azure's host agent address (`168.63.129.16`, also as an IPv4-mapped, NAT64 or 6to4 IPv6 literal) is refused;
- the host is your app's own (the host of `APP_URL`) and `endpoints.allow` doesn't list it (`url_host_not_allowed`).

Each refused host is the issue `url_host_not_allowed`, with `params.reason` `ip_literal`, `internal_name` or `refused_address`; a refused scheme is `url_scheme_not_allowed`.

**On every attempt**, whichever client sends (the package's own or one you bound to `WebhookHttpClientToken`), the scheme, port and host rules run again before anything is resolved, with the settings as they are now: an `http:` URL without `endpoints.allowHttp` or a port outside `endpoints.ports` fails the delivery for good with `invalid_url` (the endpoint stays enabled: fix the URL or the setting), and a refused host (an IP literal without `endpoints.allowIpLiterals` included) fails it with `ssrf_blocked` and disables the endpoint. So turning `allowHttp` off stops clear-text deliveries at once. Then:

- the package's resolver asks DNS (c-ares, off the libuv threadpool, A and AAAA, one try, a timeout of min(5 s, `delivery.timeoutMs` / 3)); it reads no hosts file and adds no search domains;
- every answer is checked: the framework's private, loopback, link-local, CGNAT and metadata ranges, Azure's host agent address and your app's literal `APP_URL` address, IPv4-mapped, NAT64 and 6to4 forms included. One refused answer blocks the name (`ssrf_blocked`, endpoint disabled);
- the client connects to the address it checked (no DNS rebinding), verifies TLS normally, follows no redirect and reads at most `delivery.maxResponseBytes`;
- the whole attempt (DNS, connect, TLS, response) ends within `delivery.timeoutMs`: a nameserver that never answers ends as a retryable `dns_failed`, anything slower as `timeout`, and nothing is sent.

TLS verification is never relaxed by the package, and proxy environment variables (`HTTP_PROXY`, `HTTPS_PROXY`, `NODE_USE_ENV_PROXY`) are not used. If the process runs with `NODE_TLS_REJECT_UNAUTHORIZED=0`, which turns certificate checks off for everything, the app logs a warning at boot.

A client you bind to `WebhookHttpClientToken` keeps its own resolver: the package still applies the ports, `endpoints.allow`, no redirects and the attempt deadline, but checks Azure's host agent address only in URLs, not in that resolver's answers.

### Settings

| `config/webhooks.ts` | Default | |
|---|---|---|
| `endpoints.allowHttp` | `false` | Allow `http:` endpoints. For local development: payloads and signatures cross the network unencrypted, and the app logs a warning at boot outside the `local` environment. |
| `endpoints.allowIpLiterals` | `false` | Allow IP addresses as hosts (the address checks still run on every attempt). |
| `endpoints.ports` | `[443]`, plus `80` with `allowHttp` | The only ports deliveries connect to (1 to 20 ports, each 1–65535). |
| `endpoints.allow` | `[]` | CIDR ranges or host names (`*.hooks.example.com` for subdomains; a wildcard keeps at least two labels, so never `*.com`) deliveries may reach despite the guard, including your app's own host and internal names such as `host.docker.internal` (its addresses are still checked, so list their range too, for example `192.168.65.0/24`). **Every team's endpoints can reach what is listed**: list only receivers meant for all of them. |
| `delivery.timeoutMs` | `15000` | The whole attempt, DNS included (1,000–60,000). The delivery job's timeout is this plus 30 s, at most 80 s, so it stays 5 s below a queue connection's default `retryAfter` (90 s). |
| `delivery.maxResponseBytes` | `1048576` (1 MiB) | The most of a response read, then thrown away (1 KiB–4 MiB). A larger response, even a `2xx`, is a retried failure. |
| `endpoints.disableAfterFailures`, `endpoints.disableAfterHours` | `30`, `24` | An endpoint is disabled when both hold: that many failed attempts in a row, and that many hours (1–720) since its last success or registration. |

## Who may manage endpoints

Two checks, both deny by default:

1. The `WebhookEndpoint` policy (`app/policies/webhook-endpoint.policy.ts`): `viewAny` (sees endpoints with full URLs and the delivery log, with every payload of events that name no permission), `create` (sees the draft URL and events; also asked when an update changes them), `update` (also rotate, ping, retry) and `delete`. A ping is allowed once a minute per endpoint (one of several simultaneous pings goes through).
2. For the screens, the `permissions.view` permission (default `webhooks.view`; the framework refuses tenant screens without a permission). The screens live under `uiPath` (default `/webhooks`: the endpoints there, the delivery log at `/webhooks/deliveries`); change it when a resource of your app already uses that UI path.

`create` is a tenant-wide data-export power: a subscription sends the listed fields of every such event in the team, for as long as the endpoint exists, even after its creator loses access. For events whose data not every member may read, name a permission in the catalogue:

```ts
events: {
  'payroll.run': { description: 'Payroll ran', fields: ['id', 'total'], permission: 'payroll.view' },
},
```

Subscribing an endpoint to that event (on create, a change that adds it, or a change of the endpoint's URL, which sends every event it has to a new receiver) then also needs `PermissionProvider.can(actor, 'payroll.view')` (the framework's `PermissionProviderToken`, bound by `@strutvane/auth` or your app); otherwise the request fails with `422` and the issue `event_not_permitted` on that event. Other changes (description, enabling, events it already had) are not checked again. Retrying a delivery of that event needs the permission too (`403`), and its payload is shown only with it (`payload: null` and `payloadHidden: true` otherwise). `GET /api/_webhooks/events` lists only the events the caller may subscribe to. Without a `PermissionProvider`, nobody can subscribe to an event that names a permission, and a provider that throws counts as a refusal.

## Receiving

```ts
// config/webhooks.ts
export default defineConfig((env) => ({
  incoming: { billing: { secrets: [env.string('BILLING_WEBHOOK_SECRET', '')] } },
}))

// routes/api.ts
import { verifiedWebhook } from '@strutvane/webhooks'

router.post('/webhooks/billing', verifiedWebhook('billing', async ({ payload }) => {
  // payload is unknown: validate it like any input.
}))
```

A bad signature or an old timestamp answers `401`, an oversized body `413`. A replayed message id answers `200 { duplicate: true }` without calling your handler. If your handler throws, the id is forgotten so the sender's retry is accepted.

## Commands

| Command | What it does |
|---|---|
| `node strut webhooks:retry [--tenant=<uuid>]` | Sends deliveries whose retry is due (scheduled every minute). |
| `node strut webhooks:prune [--tenant=<uuid>] [--resume-after=<uuid>]` | Deletes expired receipts, then finished deliveries older than `retentionDays`, and nulls the payloads of those older than `payloadRetentionDays` (daily). |
| `node strut webhooks:reseal [--tenant=<uuid>] [--resume-after=<uuid>]` | Seals every endpoint secret again with the current `APP_KEY` (by hand, after a key rotation). |

With tenancy on, the package keeps the teams that registered an endpoint in `webhook_tenants`, with `next_due_at`: the earliest time one of the team's deliveries is due. It is lowered in the same transaction as every delivery write that makes something due, and reset by each sweep (to the next due time, or cleared when nothing waits). `--tenant` limits any run to the named teams.

- **`webhooks:retry`** visits only the teams whose `next_due_at` has come, starting at a different team each minute. A run stops visiting after 45 seconds. With a real queue it only queues work for the workers: deliveries overdue by more than one attempt (their own job was lost) and the deferred ones, at most a cap's worth of each per team and run, so a backed-up queue doesn't grow every minute. It is an availability sweep: a failing team is logged and the others still run; the command then exits with `webhooks_runs_failed`, and after three failures in a row it stops.
- **`webhooks:prune` and `webhooks:reseal`** visit every listed team in a fixed order. The first failure stops the run and prints the last finished team: run again with `--resume-after=<that team>`. Both are idempotent, so a re-run is always safe.

`webhooks:retry` and `webhooks:prune` are scheduled `withoutOverlapping()` and `onOneServer()`. Every `tenant_key` is checked to be a UUID before the run switches to it.

**Rotating `APP_KEY`:** put the old key in `APP_PREVIOUS_KEYS`, deploy the new `APP_KEY`, run `node strut webhooks:reseal` (it reports endpoints whose secret no key opens: rotate those), then remove the old key. The framework can't tell which key opened a value, so the command re-seals every secret each time.

## Databases

0.1 is tested on SQLite (`node:sqlite`) and PostgreSQL (PGlite, with row-level security as a non-owner role), in process. **MySQL and MariaDB are not supported in 0.1**: the claim statements, the in-flight count and the endpoint-slot race need a test run on a real MySQL server, which the CI doesn't have yet. On PostgreSQL the per-team caps are fairness bounds (a burst of simultaneous writers can pass them by a few), exact on SQLite.

## Development

```bash
npm ci
npm run ci   # Biome, tsc, Vitest with coverage (SQLite and PGlite in process), tsdown
```

## Author

Strutvane is created and maintained by **Vishwajit Mall** — [@vishwajitvm](https://github.com/vishwajitvm) · vishwajitmall50@gmail.com

Trademarks: see [TRADEMARKS.md](TRADEMARKS.md).
