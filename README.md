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
- **SSRF guard.** URLs must be HTTPS on an allowed port, without credentials or IP literals, with a host name of at least two labels. At every attempt the host is resolved again and private, loopback, link-local, metadata and CGNAT addresses are refused (the framework's `HttpClient`, with the address pinned), plus Azure's host agent address and the app's own host. Redirects are never followed; responses are capped in size and the whole attempt in time. Deliveries use the package's own client (`WebhookHttpClientToken`), never the app's `HttpClientToken`, so hosts the app allows for its own integrations stay out of reach of teams' endpoints. See [SSRF protection](#ssrf-protection).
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

## SSRF protection

Endpoint URLs come from your teams, so the package treats every delivery as a request to an untrusted address.

**When a URL is saved** (`POST`/`PATCH /endpoints`), it is refused with a validation issue when:

- the scheme is not `https:` (`http:` only with `endpoints.allowHttp`), or the URL has a user name, password or fragment, or is longer than 2,048 characters;
- the port (explicit, or 443 / 80 by scheme) is not in `endpoints.ports` (`url_port_not_allowed`);
- the host is a single label (`intranet`; one trailing dot is removed first, so `intranet.` too), or a name that only means this machine or network (`localhost`, `*.localhost`, `*.local`, `*.internal`, `*.home.arpa`);
- the host is an IP literal, unless `endpoints.allowIpLiterals`; even then Azure's host agent address (`168.63.129.16`, also as an IPv4-mapped, NAT64 or 6to4 IPv6 literal) is refused;
- the host is your app's own (the host of `APP_URL`) and `endpoints.allow` doesn't list it (`url_host_not_allowed`).

**On every attempt**, whichever client sends (the package's own or one you bound to `WebhookHttpClientToken`), the port and host rules run again before anything is resolved: a port outside `endpoints.ports` fails the delivery for good with `invalid_url` (the endpoint stays enabled: fix the URL or the setting), and a refused host fails it with `ssrf_blocked` and disables the endpoint. Then:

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
| `endpoints.allow` | `[]` | CIDR ranges or host names (`*.example.com` for subdomains) deliveries may reach despite the guard, including your app's own host. **Every team's endpoints can reach what is listed**: list only receivers meant for all of them. |
| `delivery.timeoutMs` | `15000` | The whole attempt, DNS included (1,000–60,000). |
| `delivery.maxResponseBytes` | `1048576` (1 MiB) | The most of a response read, then thrown away (1 KiB–4 MiB). A larger response, even a `2xx`, is a retried failure. |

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
