# @strutvane/webhooks

Signed outgoing webhooks and verified incoming webhooks for [Strutvane](https://github.com/vishwajit-vm/strutvane) apps, following the [Standard Webhooks 1.0.0](https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md) specification (read 2026-12-28). It plays the part of spatie/laravel-webhook-server plus laravel-webhook-client.

> **Status: 0.1 in development** (branch `feat/webhooks-0.1`, not on npm yet). Design: hub [RFC-0035](https://github.com/vishwajit-vm/strutvane/blob/rfc/webhooks/docs/rfcs/0035-webhooks.md) (draft).

| | |
|---|---|
| Package | `@strutvane/webhooks` |
| Needs | `@strutvane/framework` ^0.5.0 (peer) |
| License | MIT |

## What it does

- **Endpoints per team.** Each team (tenant) registers HTTPS endpoints and subscribes them to events from a catalogue you define in `config/webhooks.ts`. Nothing outside the catalogue is ever sent.
- **Signed requests.** Every request carries `webhook-id`, `webhook-timestamp` and `webhook-signature` (`v1,` HMAC-SHA256 over `id.timestamp.body`), so receivers can use any Standard Webhooks library.
- **Delivery through the queue.** Retries back off (5 s, 5 min, 30 min, 2 h, 5 h, 10 h, 14 h, 20 h, 24 h, with jitter), honour `Retry-After` on 429/503, stop after `maxAttempts`, and every attempt is logged (status, duration, error code; never the response body).
- **Endpoints switch themselves off** after `410 Gone`, after too many failures in a row, or when the address turns out to be internal. An event `webhooks.endpoint.disabled` is emitted.
- **Secret rotation with overlap.** The old secret is still sent next to the new one for `overlapHours` (default 24), so receivers can switch without dropping a message. Secrets are stored encrypted with the app key and shown only once.
- **SSRF guard.** URLs must be HTTPS, without credentials or IP literals; at every attempt the host is resolved and private, loopback, link-local, metadata and CGNAT addresses are refused (the framework's `HttpClient`, with the address pinned). Redirects are never followed; responses are capped in size and time. Deliveries use the package's own client (`WebhookHttpClientToken`), never the app's `HttpClientToken`, so hosts the app allows for its own integrations stay out of reach of teams' endpoints.
- **Incoming verification.** `verifiedWebhook('billing', handler)` checks the signature in constant time, the timestamp tolerance (5 minutes) and the body size, and refuses replays of a message id.
- **Admin API and screens.** `/api/_webhooks/*` (endpoints, deliveries, events, rotate, ping, retry) and two screens for `@strutvane/ui`.

## Install

```bash
npm install @strutvane/webhooks
node strut install:webhooks
node strut migrate
```

The installer writes `config/webhooks.ts`, `app/policies/webhook-endpoint.policy.ts` (denies everyone until you say who) and the migration, and adds the provider. Run a queue worker (`node strut queue:work`) and the scheduler: `webhooks:retry` runs every minute (it also sends retries when the queue connection is `sync`, which ignores delays).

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

Any listed event emitted on the event bus (including model events such as `post.created`) is sent to the subscribed endpoints of the team it was emitted in. A model event sends only the listed fields (or only the id). You can also send directly:

```ts
import { webhooks } from '@strutvane/webhooks'

await webhooks().send('invoice.paid', { id: invoice.id, total: invoice.total })
```

Sending is idempotent per event id: the same domain event never creates two deliveries.

Each team may have at most `delivery.maxInFlightPerTenant` attempts in flight (default 10 with tenancy; no limit without, unless you set one). Further deliveries are deferred, never dropped: each finished attempt hands its slot to the team's oldest waiting delivery, and `webhooks:retry` is the backstop. So one team's slow receivers can't hold every worker, and a big backlog doesn't flood the queue. The cap is exact on SQLite and close on PostgreSQL and MySQL (a burst of simultaneous claims can pass it by a few). There is no per-endpoint cap yet: inside one team, one slow endpoint can use the team's whole budget.

The endpoint cap (`endpoints.maxPerTenant`) holds even when endpoints are created at the same moment: each endpoint takes a numbered slot under a unique index. If you lower the cap, endpoints a team already has above it are kept.

Use a real queue connection in production. With `sync`, each delivery runs inside the request that emitted the event (holding it for up to `timeoutMs` per endpoint), and retries wait for `webhooks:retry`.

## Who may manage endpoints

Two checks, both deny by default:

1. The `WebhookEndpoint` policy (`app/policies/webhook-endpoint.policy.ts`): `viewAny` (sees endpoints with full URLs and every payload sent), `create` (sees the draft URL and events; also asked when an update changes them), `update` (also rotate, ping, retry) and `delete`. A ping is allowed once a minute per endpoint.
2. For the screens, the `webhooks.manage` permission (the framework refuses tenant screens without a permission).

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
| `node strut webhooks:prune [--tenant=<uuid>]` | Deletes finished deliveries older than `retentionDays` and expired receipts (daily). |

With tenancy on, both visit every team that has registered an endpoint (the package keeps that list in `webhook_tenants`), starting at a different team each minute; `--tenant` limits a run to the named teams. A `webhooks:retry` run stops visiting after 45 seconds, and with a real queue it only queues the due deliveries for the workers. Both are scheduled `withoutOverlapping()` and `onOneServer()`. If any team fails, the command exits with `webhooks_runs_failed` (the log names each team); after three failures in a row it stops.

## Development

```bash
npm ci
npm run ci   # Biome, tsc, Vitest with coverage (SQLite and PGlite in process), tsdown
```
