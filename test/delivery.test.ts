/**
 * Sending and delivering on a real app (SQLite, the sync queue connection, the faked HTTP client):
 * the signed request, the event-bus bridge and model events, idempotence, the retry schedule with
 * Retry-After and the sweep, max attempts, disabling (410, repeated failures, an unreadable
 * secret), secret rotation with overlap, and the claim races.
 */

import type { HttpClient } from '@strutvane/framework'
import { EncrypterToken } from '@strutvane/framework'
import { EventBusToken } from '@strutvane/framework/core'
import { currentTenant, runWithoutTenant, sql, unsafeRaw } from '@strutvane/framework/database'
import { describe, expect, it } from 'vitest'
import type { WebhookBus } from '../src/service.ts'
import { verifySignature } from '../src/signature.ts'
import { WebhookStore } from '../src/store.ts'
import { endpoint, HOOK_URL, HOUR, MINUTE, type WebhooksApp, webhooksApp } from './helpers/app.ts'

type RecordedRequest = ReturnType<HttpClient['recorded']>[number]

function last(fx: WebhooksApp): RecordedRequest {
  const request = fx.http.recorded().at(-1)
  if (request === undefined) throw new Error('nothing was sent')
  return request
}

function verifies(request: RecordedRequest, secrets: readonly string[]): boolean {
  return verifySignature(
    secrets,
    request.headers.get('webhook-signature') ?? '',
    request.headers.get('webhook-id') ?? '',
    Number(request.headers.get('webhook-timestamp')),
    request.body ?? '',
  )
}

async function deliveries(fx: WebhooksApp): Promise<Record<string, unknown>[]> {
  return fx.rows('webhook_deliveries')
}

async function sweep(fx: WebhooksApp) {
  return fx.inApp(() => fx.service().sweep())
}

describe('sending', () => {
  it('signs every request per Standard Webhooks and logs the attempt without the response', async () => {
    const fx = await webhooksApp()
    const { secret } = await endpoint(fx)
    fx.http.fake({ '*': { status: 200, body: { echo: 'big response body that is never stored' } } })
    const sent = await fx.inApp(() =>
      fx.service().send('invoice.paid', { id: 7, total: 10, card: '4111' }),
    )
    expect(sent.deliveries).toBe(1)
    const request = last(fx)
    expect(request.method).toBe('POST')
    expect(request.url).toBe(HOOK_URL)
    expect(request.headers.get('content-type')).toBe('application/json')
    expect(request.headers.get('user-agent')).toBe('Strutvane-Webhooks/0.1')
    expect(request.headers.get('webhook-id')).toBe(sent.messageId)
    expect(Number(request.headers.get('webhook-timestamp'))).toBe(Math.floor(fx.clock.now() / 1000))
    expect(verifies(request, [secret])).toBe(true)
    expect(request.json()).toEqual({
      type: 'invoice.paid',
      timestamp: new Date(fx.clock.now()).toISOString(),
      data: { id: 7, total: 10 },
    })
    const [delivery] = await deliveries(fx)
    expect(delivery).toMatchObject({ status: 'succeeded', attempts: 1, last_status: 200 })
    const attempts = await fx.rows('webhook_attempts')
    expect(attempts).toHaveLength(1)
    expect(attempts[0]).toMatchObject({ attempt: 1, status_code: 200, outcome: 'succeeded' })
    expect(JSON.stringify(attempts)).not.toContain('never stored')
  })

  it('sends only to enabled endpoints subscribed to the event', async () => {
    const fx = await webhooksApp()
    await endpoint(fx, { url: 'https://a.example.com/in', events: ['invoice.paid'] })
    await endpoint(fx, { url: 'https://b.example.com/in', events: ['invoice.refunded'] })
    const off = await endpoint(fx, { url: 'https://c.example.com/in', events: ['invoice.paid'] })
    await fx.inApp(() => fx.service().updateEndpoint(off.id, { enabled: false }))
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
    expect(fx.http.recorded().map((r) => r.url)).toEqual(['https://a.example.com/in'])
  })

  it('is idempotent per idempotencyKey', async () => {
    const fx = await webhooksApp()
    await endpoint(fx)
    const id = '0193b2a4-c0de-7000-8000-00000000000a'
    const first = await fx.inApp(() =>
      fx.service().send('invoice.paid', { id: 1 }, { idempotencyKey: id }),
    )
    const again = await fx.inApp(() =>
      fx.service().send('invoice.paid', { id: 1 }, { idempotencyKey: id }),
    )
    expect(first).toEqual({
      messageId: 'msg_0193b2a4c0de7000800000000000000a',
      deliveries: 1,
      deferred: 0,
    })
    expect(again.deliveries).toBe(0)
    expect(await deliveries(fx)).toHaveLength(1)
    expect(fx.http.recorded()).toHaveLength(1)
  })

  it('refuses events outside the catalogue and oversized payloads', async () => {
    const fx = await webhooksApp({
      settings: { events: { 'invoice.paid': {} }, delivery: { maxPayloadBytes: 1024 } },
    })
    await endpoint(fx)
    await expect(fx.inApp(() => fx.service().send('user.deleted', {}))).rejects.toMatchObject({
      code: 'webhooks_unknown_event',
    })
    await expect(
      fx.inApp(() => fx.service().send('invoice.paid', { s: 'x'.repeat(2000) })),
    ).rejects.toMatchObject({
      code: 'webhooks_payload_too_large',
    })
    expect(fx.http.recorded()).toHaveLength(0)
  })

  it('bridges catalogue events from the event bus, and only those with listen', async () => {
    const fx = await webhooksApp()
    await endpoint(fx, { events: ['invoice.paid', 'audit.logged'] })
    const bus = fx.app.make(EventBusToken) as unknown as WebhookBus
    await fx.inApp(async () => {
      await bus.emit('invoice.paid', { id: 9, total: 5, internal: 'x' })
      await bus.emit('audit.logged', { id: 1 })
      await bus.emit('unlisted.event', { id: 2 })
    })
    expect(fx.http.recorded()).toHaveLength(1)
    expect(last(fx).json()).toMatchObject({ type: 'invoice.paid', data: { id: 9, total: 5 } })
  })

  it('sends model events with the listed fields only', async () => {
    const fx = await webhooksApp()
    await endpoint(fx, { events: ['post.created'] })
    await fx.create('posts', { title: 'Hello', secret_note: 'do not send' })
    expect(fx.http.recorded()).toHaveLength(1)
    const body = last(fx).json() as { data: unknown }
    expect(body.data).toEqual({ id: 1, title: 'Hello' })
    expect(JSON.stringify(body)).not.toContain('do not send')
  })

  it('logs instead of failing the emitter when the tables are missing', async () => {
    const fx = await webhooksApp({ skipMigrations: true })
    const bus = fx.app.make(EventBusToken) as unknown as WebhookBus
    await fx.inApp(() => bus.emit('invoice.paid', { id: 1 }))
    expect(fx.logger.messages('error')).toContain(
      'webhooks: an event could not be queued for delivery',
    )
  })
})

describe('retries', () => {
  it('retries failures on the backoff schedule through the sweep, then succeeds', async () => {
    const fx = await webhooksApp({
      settings: { events: { 'invoice.paid': {} }, delivery: { backoff: [10, 60] } },
    })
    await endpoint(fx)
    fx.http.fake({ '*': { status: 500 } })
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
    let [row] = await deliveries(fx)
    expect(row).toMatchObject({
      status: 'pending',
      attempts: 1,
      last_status: 500,
      last_error: 'http_status',
    })
    const next = Number(row?.['next_attempt_at'])
    expect(next - fx.clock.now()).toBeGreaterThanOrEqual(9_000)
    expect(next - fx.clock.now()).toBeLessThanOrEqual(11_000)
    // Not due yet: the sweep leaves it.
    expect(await sweep(fx)).toEqual({ attempted: 0, succeeded: 0 })
    fx.clock.advance(12_000)
    expect(await sweep(fx)).toEqual({ attempted: 1, succeeded: 0 })
    ;[row] = await deliveries(fx)
    expect(row).toMatchObject({ status: 'pending', attempts: 2 })
    fx.http.fake({ '*': { status: 202 } })
    fx.clock.advance(2 * MINUTE)
    expect(await sweep(fx)).toEqual({ attempted: 1, succeeded: 1 })
    ;[row] = await deliveries(fx)
    expect(row).toMatchObject({ status: 'succeeded', attempts: 3, last_status: 202 })
    const endpoints = await fx.rows('webhook_endpoints')
    expect(endpoints[0]).toMatchObject({ consecutive_failures: 0 })
    expect((await fx.rows('webhook_attempts')).map((a) => a['attempt'])).toEqual([1, 2, 3])
  })

  it('honours Retry-After on 429 and 503 (capped at a day)', async () => {
    const fx = await webhooksApp()
    await endpoint(fx)
    fx.http.fake({ '*': { status: 429, headers: { 'retry-after': '3600' } } })
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
    const [row] = await deliveries(fx)
    expect(Number(row?.['next_attempt_at']) - fx.clock.now()).toBe(3_600_000)
  })

  it('fails the delivery after maxAttempts', async () => {
    const fx = await webhooksApp({
      settings: { events: { 'invoice.paid': {} }, delivery: { maxAttempts: 2, backoff: [1] } },
    })
    await endpoint(fx)
    fx.http.fake({ '*': { status: 502 } })
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
    fx.clock.advance(5_000)
    await sweep(fx)
    const [row] = await deliveries(fx)
    expect(row).toMatchObject({ status: 'failed', attempts: 2, last_status: 502 })
    expect(row?.['finished_at']).not.toBeNull()
    fx.clock.advance(HOUR)
    expect(await sweep(fx)).toEqual({ attempted: 0, succeeded: 0 })
  })

  it('treats a redirect as a failure and never follows it', async () => {
    const fx = await webhooksApp()
    await endpoint(fx)
    fx.http.fake({ '*': { status: 302, headers: { location: 'http://169.254.169.254/' } } })
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
    expect(fx.http.recorded()).toHaveLength(1)
    const [row] = await deliveries(fx)
    expect(row).toMatchObject({ status: 'pending', last_status: 302 })
  })

  it('records transport errors as retryable attempts', async () => {
    const fx = await webhooksApp()
    await endpoint(fx)
    fx.http.fake({ 'other.example.com/*': { status: 200 } }) // no fake for the endpoint: a stray request
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
    const [row] = await deliveries(fx)
    expect(row).toMatchObject({ status: 'pending', last_error: 'send_failed' })
    expect((await fx.rows('webhook_attempts'))[0]).toMatchObject({
      outcome: 'failed',
      status_code: null,
    })
  })

  it('lets an admin retry a failed delivery once more', async () => {
    const fx = await webhooksApp({
      settings: { events: { 'invoice.paid': {} }, delivery: { maxAttempts: 1 } },
    })
    await endpoint(fx)
    fx.http.fake({ '*': { status: 500 } })
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
    const [row] = await deliveries(fx)
    expect(row?.['status']).toBe('failed')
    fx.http.fake({ '*': { status: 200 } })
    const retried = await fx.inApp(() => fx.service().retryDelivery(String(row?.['uuid'])))
    expect(retried).toMatchObject({ status: 'succeeded', attempts: 2 })
    await expect(
      fx.inApp(() => fx.service().retryDelivery(String(row?.['uuid']))),
    ).rejects.toMatchObject({ code: 'webhooks_conflict' })
  })
})

describe('disabling', () => {
  it('disables on 410 Gone, cancels pending deliveries and emits the event', async () => {
    const fx = await webhooksApp({
      settings: { events: { 'invoice.paid': {} }, delivery: { backoff: [3600] } },
    })
    const { id } = await endpoint(fx)
    const events: unknown[] = []
    const bus = fx.app.make(EventBusToken) as unknown as WebhookBus
    bus.on('webhooks.endpoint.disabled', (event) => {
      events.push(event.payload)
    })
    fx.http.fake({ '*': { status: 500 } })
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
    fx.http.fake({ '*': { status: 410 } })
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 2 }))
    const rows = await deliveries(fx)
    expect(rows.map((r) => r['status'])).toEqual(['cancelled', 'failed'])
    expect((await fx.rows('webhook_endpoints'))[0]).toMatchObject({ disabled_reason: 'gone' })
    expect(events).toEqual([{ endpointId: id, reason: 'gone' }])
    expect(fx.logger.messages('warn')).toContain('webhooks: an endpoint was disabled')
    // Re-enabling resets the failure count.
    const view = await fx.inApp(() => fx.service().updateEndpoint(id, { enabled: true }))
    expect(view).toMatchObject({ enabled: true, disabledReason: null, consecutiveFailures: 0 })
  })

  it('disables after disableAfterFailures failed attempts in a row, once disableAfterHours have passed', async () => {
    const fx = await webhooksApp({
      settings: { events: { 'invoice.paid': {} }, endpoints: { disableAfterFailures: 3 } },
    })
    await endpoint(fx)
    // Registered 24 hours ago, never a success: the time side of the rule holds already.
    fx.clock.advance(24 * HOUR)
    fx.http.fake({ '*': { status: 500 } })
    for (let i = 0; i < 3; i++) await fx.inApp(() => fx.service().send('invoice.paid', { id: i }))
    expect((await fx.rows('webhook_endpoints'))[0]).toMatchObject({
      disabled_reason: 'failures',
      consecutive_failures: 3,
    })
    expect((await deliveries(fx)).map((r) => r['status'])).toEqual([
      'cancelled',
      'cancelled',
      'failed',
    ])
    fx.http.fake({ '*': { status: 200 } })
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 9 }))
    expect(await deliveries(fx)).toHaveLength(3)
  })

  it('cancels a claimed delivery whose endpoint was disabled meanwhile', async () => {
    const fx = await webhooksApp()
    const { id } = await endpoint(fx)
    fx.http.fake({ '*': { status: 500 } })
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
    await fx.inApp(async () => {
      await runWithoutTenant('test', () =>
        fx.connection.run(
          unsafeRaw(
            'test',
            sql`UPDATE webhook_endpoints SET disabled_reason = ${'manual'} WHERE uuid = ${id}`,
          ),
        ),
      )
    })
    fx.clock.advance(HOUR)
    expect(await sweep(fx)).toEqual({ attempted: 0, succeeded: 0 })
    expect((await deliveries(fx))[0]).toMatchObject({ status: 'cancelled' })
  })

  it('fails closed without sending when the secret can’t be decrypted, retrying instead of disabling at once', async () => {
    const fx = await webhooksApp({
      settings: {
        events: { 'invoice.paid': {} },
        endpoints: { disableAfterFailures: 2, disableAfterHours: 1 },
      },
    })
    const { id } = await endpoint(fx)
    const tamper = () =>
      fx.inApp(() =>
        runWithoutTenant('test', () =>
          fx.connection.run(
            unsafeRaw(
              'test',
              sql`UPDATE webhook_endpoints SET secret = ${'tampered'} WHERE uuid = ${id}`,
            ),
          ),
        ),
      )
    await tamper()
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
    expect(fx.http.recorded()).toHaveLength(0)
    // One misconfigured worker (a different APP_KEY) must not disable the endpoint or cancel its
    // queue: the delivery waits for a retry, and the problem is logged for the operator.
    expect((await fx.rows('webhook_endpoints'))[0]).toMatchObject({ disabled_reason: null })
    expect((await deliveries(fx))[0]).toMatchObject({
      status: 'pending',
      last_error: 'secret_unreadable',
    })
    expect((await fx.rows('webhook_attempts'))[0]).toMatchObject({
      error: 'secret_unreadable',
      outcome: 'failed',
    })
    expect(fx.logger.messages('error')).toContain(
      'webhooks: an endpoint secret could not be decrypted',
    )
    // Still unreadable at the failure threshold: disabled with that reason.
    fx.clock.advance(HOUR)
    await sweep(fx)
    expect((await fx.rows('webhook_endpoints'))[0]).toMatchObject({
      disabled_reason: 'secret_unreadable',
    })
    const rotated = await fx.inApp(() => fx.service().rotateSecret(id))
    // The unreadable secret is not kept as the "previous" one, and the endpoint is enabled again.
    expect(rotated.endpoint).toMatchObject({ enabled: true, previousSecretUntil: null })
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 2 }))
    expect(verifies(last(fx), [rotated.secret])).toBe(true)
  })
})

describe('secrets', () => {
  it('stores secrets encrypted, never in plain text', async () => {
    const fx = await webhooksApp()
    const { secret } = await endpoint(fx)
    const [row] = await fx.rows('webhook_endpoints')
    expect(String(row?.['secret'])).not.toContain(secret.slice(6))
    expect(JSON.stringify(row)).not.toContain(secret)
    const encrypter = fx.app.make(EncrypterToken)
    // Sealed for this endpoint: the purpose carries its uuid.
    expect(
      encrypter.decryptString(String(row?.['secret']), {
        purpose: `webhooks.endpoint-secret:${String(row?.['uuid'])}`,
      }),
    ).toBe(secret)
    // Another purpose (the bare one, or no purpose) can't read it.
    expect(() =>
      encrypter.decryptString(String(row?.['secret']), { purpose: 'webhooks.endpoint-secret' }),
    ).toThrow()
    expect(() => encrypter.decryptString(String(row?.['secret']))).toThrow()
  })

  it('signs with both secrets during the rotation overlap, then only the new one', async () => {
    const fx = await webhooksApp({
      settings: { events: { 'invoice.paid': {} }, secrets: { overlapHours: 2 } },
    })
    const old = await endpoint(fx)
    const rotated = await fx.inApp(() => fx.service().rotateSecret(old.id))
    expect(rotated.secret).not.toBe(old.secret)
    expect(rotated.endpoint.previousSecretUntil).toBe(
      new Date(fx.clock.now() + 2 * HOUR).toISOString(),
    )
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
    let request = last(fx)
    expect(request.headers.get('webhook-signature')?.split(' ')).toHaveLength(2)
    expect(verifies(request, [old.secret])).toBe(true)
    expect(verifies(request, [rotated.secret])).toBe(true)
    fx.clock.advance(2 * HOUR + 1)
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 2 }))
    request = last(fx)
    expect(request.headers.get('webhook-signature')?.split(' ')).toHaveLength(1)
    expect(verifies(request, [old.secret])).toBe(false)
    expect(verifies(request, [rotated.secret])).toBe(true)
  })

  it('drops the old secret at once with overlapHours 0', async () => {
    const fx = await webhooksApp({
      settings: { events: { 'invoice.paid': {} }, secrets: { overlapHours: 0 } },
    })
    const old = await endpoint(fx)
    const rotated = await fx.inApp(() => fx.service().rotateSecret(old.id))
    expect(rotated.endpoint.previousSecretUntil).toBeNull()
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
    expect(verifies(last(fx), [old.secret])).toBe(false)
  })
})

describe('claims', () => {
  it('sends an attempt once when two workers race for it', async () => {
    const fx = await webhooksApp()
    await endpoint(fx)
    fx.http.fake({ '*': { status: 500 } })
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
    fx.clock.advance(HOUR)
    const id = String((await deliveries(fx))[0]?.['id'])
    const before = fx.http.recorded().length
    const results = await fx.inApp(() =>
      Promise.all([fx.service().deliver(id), fx.service().deliver(id), fx.service().deliver(id)]),
    )
    expect(results.filter((r) => r !== undefined)).toHaveLength(1)
    expect(fx.http.recorded().length - before).toBe(1)
  })

  it('takes over a delivery whose worker stopped mid-attempt, without repeating the attempt number', async () => {
    const fx = await webhooksApp()
    await endpoint(fx)
    fx.http.fake({ '*': { status: 500 } })
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
    const id = String((await deliveries(fx))[0]?.['id'])
    // A worker claims attempt 2 and dies before it finishes.
    fx.clock.advance(HOUR)
    await fx.inApp(() =>
      runWithoutTenant('test', () =>
        fx.connection.run(
          unsafeRaw(
            'test',
            sql`UPDATE webhook_deliveries SET status = ${'sending'}, attempts = attempts + 1, claimed_until = ${fx.clock.now() + MINUTE} WHERE id = ${Number(id)}`,
          ),
        ),
      ),
    )
    expect(await sweep(fx)).toEqual({ attempted: 0, succeeded: 0 })
    fx.clock.advance(2 * MINUTE)
    fx.http.fake({ '*': { status: 200 } })
    expect(await sweep(fx)).toEqual({ attempted: 1, succeeded: 1 })
    expect((await fx.rows('webhook_attempts')).map((a) => a['attempt'])).toEqual([1, 3])
  })

  it('ignores unknown and malformed delivery ids', async () => {
    const fx = await webhooksApp()
    expect(await fx.inApp(() => fx.service().deliver('999'))).toBeUndefined()
    expect(await fx.inApp(() => fx.service().deliver('1 OR 1=1'))).toBeUndefined()
  })
})

describe('rules re-applied at send time', () => {
  it('sends nothing to a saved http: URL or IP literal once the setting is off', async () => {
    const fx = await webhooksApp()
    for (const [url, error] of [
      ['http://hooks.receiver.example:443/in', 'invalid_url'],
      ['https://203.0.113.7/in', 'ssrf_blocked'],
    ] as const) {
      const { id } = await endpoint(fx)
      await fx.inApp(() =>
        runWithoutTenant('test', () =>
          fx.connection.run(
            unsafeRaw('test', sql`UPDATE webhook_endpoints SET url = ${url} WHERE uuid = ${id}`),
          ),
        ),
      )
      await fx.inApp(() => fx.service().send('invoice.paid', { id: url }))
      expect(fx.http.recorded(), url).toHaveLength(0)
      const attempts = await fx.rows('webhook_attempts')
      expect(attempts.at(-1)?.['error'], url).toBe(error)
      await fx.inApp(() => fx.service().deleteEndpoint(id))
    }
  })
})

describe('pruning', () => {
  it('deletes finished deliveries older than retentionDays and keeps the rest', async () => {
    const fx = await webhooksApp({ settings: { events: { 'invoice.paid': {} }, retentionDays: 1 } })
    await endpoint(fx)
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
    fx.http.fake({ '*': { status: 500 } })
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 2 }))
    fx.clock.advance(25 * HOUR)
    expect(await fx.inApp(() => fx.service().prune())).toEqual({ deliveries: 1, payloads: 0 })
    expect((await deliveries(fx)).map((r) => r['status'])).toEqual(['pending'])
    expect(await fx.rows('webhook_attempts')).toHaveLength(1)
  })

  it('nulls the payloads of finished deliveries after payloadRetentionDays, never pending ones', async () => {
    const fx = await webhooksApp({
      settings: {
        events: { 'invoice.paid': {} },
        retentionDays: 30,
        payloadRetentionDays: 2,
        delivery: { maxAttempts: 2, backoff: [604_800] },
      },
    })
    await endpoint(fx)
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1, email: 'a@example.com' }))
    fx.http.fake({ '*': { status: 500 } })
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 2 }))
    fx.clock.advance(47 * HOUR)
    expect(await fx.inApp(() => fx.service().prune())).toEqual({ deliveries: 0, payloads: 0 })
    fx.clock.advance(2 * HOUR)
    expect(await fx.inApp(() => fx.service().prune())).toEqual({ deliveries: 0, payloads: 1 })
    const rows = await deliveries(fx)
    expect(rows.map((r) => [r['status'], r['payload'] === null])).toEqual([
      ['succeeded', true],
      ['pending', false],
    ])
    // Idempotent: nothing more to drop.
    expect(await fx.inApp(() => fx.service().prune())).toEqual({ deliveries: 0, payloads: 0 })
    // The log row stays, without the body.
    const detail = await fx.inApp(() => fx.service().findDelivery(String(rows[0]?.['uuid'])))
    expect(detail).toMatchObject({ status: 'succeeded', payload: null })
    expect(JSON.stringify(detail)).not.toContain('a@example.com')
  })

  it('never sends an empty body for a delivery whose payload is gone', async () => {
    const fx = await webhooksApp({
      settings: { events: { 'invoice.paid': {} }, delivery: { maxAttempts: 3 } },
    })
    await endpoint(fx)
    fx.http.fake({ '*': { status: 500 } })
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
    expect(fx.http.recorded()).toHaveLength(1)
    // A pending delivery whose payload was nulled (by hand, or a race with a prune).
    await fx.inApp(() =>
      runWithoutTenant('test', () =>
        fx.connection.run(unsafeRaw('test', sql`UPDATE webhook_deliveries SET payload = NULL`)),
      ),
    )
    fx.clock.advance(HOUR)
    await sweep(fx)
    expect(fx.http.recorded()).toHaveLength(1)
    expect((await deliveries(fx))[0]).toMatchObject({
      status: 'failed',
      last_error: 'payload_missing',
    })
    // The store itself refuses to requeue it, whatever the caller read before (a prune between
    // the read and the write).
    const [row] = await deliveries(fx)
    const store = new WebhookStore({ tenant: () => currentTenant() })
    expect(await fx.inApp(() => store.requeue(String(row?.['id']), fx.clock.now()))).toBe(false)
    expect((await deliveries(fx))[0]).toMatchObject({ status: 'failed' })
    expect(fx.http.recorded()).toHaveLength(1)
  })

  it('refuses to retry a delivery whose payload was dropped', async () => {
    const fx = await webhooksApp({
      settings: {
        events: { 'invoice.paid': {} },
        payloadRetentionDays: 1,
        delivery: { maxAttempts: 1 },
      },
    })
    await endpoint(fx)
    fx.http.fake({ '*': { status: 500 } })
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
    fx.clock.advance(25 * HOUR)
    expect(await fx.inApp(() => fx.service().prune())).toEqual({ deliveries: 0, payloads: 1 })
    const [row] = await deliveries(fx)
    expect(row).toMatchObject({ status: 'failed', payload: null })
    await expect(
      fx.inApp(() => fx.service().retryDelivery(String(row?.['uuid']))),
    ).rejects.toMatchObject({ code: 'webhooks_conflict' })
    expect(fx.http.recorded()).toHaveLength(1)
  })
})
