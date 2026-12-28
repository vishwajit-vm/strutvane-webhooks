/**
 * The event-bus bridge and `send()` options (RFC-0035 §3), on a real app:
 *
 * - message ids from `idempotencyKey` (the emitter's retry creates no second delivery), and a
 *   fresh UUIDv7 for a `send()` without one;
 * - `send(…, { tenantId })` outside a tenant, and the refusals that keep it fail closed;
 * - the tenant rule for custom events (`tenant: 'event' | 'context'`), mismatches and events
 *   without a tenant;
 * - model events from the real ORM: `record` picked to `fields`, `changed` filtered, `soft`;
 * - the per-process subscription cache, the listener budget and caught listener errors;
 * - `send()` inside the app's transaction: the deliveries roll back with it.
 */
import { createHash } from 'node:crypto'
import { EventBusToken } from '@strutvane/framework/core'
import { Model, runWithoutTenant, sql, unsafeRaw } from '@strutvane/framework/database'
import { describe, expect, it } from 'vitest'
import type { WebhookBus } from '../src/service.ts'
import { endpoint, TENANT_A, TENANT_B, type WebhooksApp, webhooksApp } from './helpers/app.ts'

const busOf = (fx: WebhooksApp): WebhookBus => fx.app.make(EventBusToken) as unknown as WebhookBus

const sent = (fx: WebhooksApp): { type: string; timestamp: string; data: unknown }[] =>
  fx.http.recorded().map((request) => JSON.parse(String(request.body)))

const deliveries = (fx: WebhooksApp, tenant?: string) => fx.rows('webhook_deliveries', tenant)

describe('message ids', () => {
  it('derives a bridged event’s id from its idempotencyKey, so an emitter’s retry sends once', async () => {
    const fx = await webhooksApp()
    await endpoint(fx)
    const bus = busOf(fx)
    const key = 'invoice-paid:7'
    await fx.inApp(async () => {
      await bus.emit('invoice.paid', { id: 7, total: 1 }, { idempotencyKey: key })
      await bus.emit('invoice.paid', { id: 7, total: 1 }, { idempotencyKey: key })
    })
    expect(fx.http.recorded()).toHaveLength(1)
    const expected = `msg_${createHash('sha256').update(key).digest('hex').slice(0, 32)}`
    expect(fx.http.recorded()[0]?.headers.get('webhook-id')).toBe(expected)
    expect((await deliveries(fx))[0]?.['message_id']).toBe(expected)
  })

  it('uses the event id when no key was set, and occurredAt as the timestamp', async () => {
    const fx = await webhooksApp()
    await endpoint(fx)
    const result = await fx.inApp(() => busOf(fx).emit('invoice.paid', { id: 1 }))
    const event = (result as { event: { id: string; occurredAt: string } }).event
    expect(fx.http.recorded()[0]?.headers.get('webhook-id')).toBe(
      `msg_${event.id.replaceAll('-', '').toLowerCase()}`,
    )
    expect(sent(fx)[0]?.timestamp).toBe(new Date(event.occurredAt).toISOString())
  })

  it('gives every send() without an idempotencyKey a fresh UUIDv7 message id', async () => {
    const fx = await webhooksApp()
    await endpoint(fx)
    const first = await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
    const second = await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
    expect(first.messageId).not.toBe(second.messageId)
    // msg_ + the UUID's hex: the version digit is the 13th hex digit.
    for (const { messageId } of [first, second]) expect(messageId[4 + 12]).toBe('7')
    expect(await deliveries(fx)).toHaveLength(2)
  })
})

describe('send() and tenants', () => {
  it('sends outside a tenant with a valid tenantId, and refuses everything else', async () => {
    const fx = await webhooksApp({ tenancy: true })
    await endpoint(fx, { url: 'https://a.example.com/in' }, TENANT_A)
    await endpoint(fx, { url: 'https://b.example.com/in' }, TENANT_B)
    const service = fx.service()
    await expect(fx.inApp(() => service.send('invoice.paid', { id: 1 }))).rejects.toMatchObject({
      code: 'webhooks_tenant_required',
    })
    await expect(
      fx.inApp(() => service.send('invoice.paid', { id: 1 }, { tenantId: 'acme' })),
    ).rejects.toMatchObject({ code: 'webhooks_tenant_required' })
    // Another tenant than the one the code runs in.
    await expect(
      fx.inApp(() => service.send('invoice.paid', { id: 1 }, { tenantId: TENANT_B }), TENANT_A),
    ).rejects.toMatchObject({ code: 'webhooks_tenant_required' })
    // No switch inside an open transaction (it began in no tenant).
    await expect(
      fx.inApp(() =>
        fx.connection.transaction(() =>
          service.send('invoice.paid', { id: 1 }, { tenantId: TENANT_A }),
        ),
      ),
    ).rejects.toMatchObject({ code: 'webhooks_tenant_required' })
    expect(fx.http.recorded()).toHaveLength(0)
    expect(
      (await fx.inApp(() => service.send('invoice.paid', { id: 1 }, { tenantId: TENANT_B })))
        .deliveries,
    ).toBe(1)
    // The same tenant, in any case, is no switch at all.
    expect(
      (
        await fx.inApp(
          () => service.send('invoice.paid', { id: 2 }, { tenantId: TENANT_A.toUpperCase() }),
          TENANT_A,
        )
      ).deliveries,
    ).toBe(1)
    expect(fx.http.recorded().map((r) => r.url)).toEqual([
      'https://b.example.com/in',
      'https://a.example.com/in',
    ])
  })

  it('ignores tenantId without tenancy', async () => {
    const fx = await webhooksApp()
    await endpoint(fx)
    expect(
      (await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }, { tenantId: 'x' })))
        .deliveries,
    ).toBe(1)
  })

  it('rolls the deliveries back with the app’s transaction (the guaranteed path)', async () => {
    const fx = await webhooksApp({ tenancy: true })
    await endpoint(fx, {}, TENANT_A)
    await expect(
      fx.inApp(
        () =>
          fx.connection.transaction(async () => {
            await fx.service().send('invoice.paid', { id: 1 })
            throw new Error('the change failed')
          }),
        TENANT_A,
      ),
    ).rejects.toThrow('the change failed')
    expect(await deliveries(fx, TENANT_A)).toHaveLength(0)
    expect(fx.http.recorded()).toHaveLength(0)
    // Committed: the job goes out after the commit.
    await fx.inApp(
      () => fx.connection.transaction(() => fx.service().send('invoice.paid', { id: 2 })),
      TENANT_A,
    )
    expect(fx.http.recorded()).toHaveLength(1)
  })
})

describe('the tenant rule for bridged events', () => {
  const settings = {
    events: {
      'invoice.paid': { fields: ['id'] },
      'order.placed': { tenant: 'context' },
    },
  }

  it('delivers an event only in the tenant its tenantId names', async () => {
    const fx = await webhooksApp({ tenancy: true, settings })
    await endpoint(fx, { url: 'https://a.example.com/in', events: ['invoice.paid'] }, TENANT_A)
    await endpoint(fx, { url: 'https://b.example.com/in', events: ['invoice.paid'] }, TENANT_B)
    const bus = busOf(fx)
    // The context alone is not enough for tenant: 'event' (the default).
    await fx.inApp(() => bus.emit('invoice.paid', { id: 1 }), TENANT_A)
    expect(fx.http.recorded()).toHaveLength(0)
    expect(fx.logger.messages('debug')).toContain(
      'webhooks: an event without a tenant was not sent',
    )
    // tenantId outside any tenant: the listener switches to it.
    await fx.inApp(() => bus.emit('invoice.paid', { id: 2 }, { tenantId: TENANT_B }))
    expect(fx.http.recorded().map((r) => r.url)).toEqual(['https://b.example.com/in'])
    // tenantId and the context disagree: not delivered, a warning with names only.
    await fx.inApp(() => bus.emit('invoice.paid', { id: 3 }, { tenantId: TENANT_B }), TENANT_A)
    expect(fx.http.recorded()).toHaveLength(1)
    const warning = fx.logger.entries.find((e) =>
      e.message.startsWith('webhooks: an event was not sent (its tenant differs'),
    )
    expect(warning?.fields).toEqual({ event: 'invoice.paid' })
    // A malformed tenant id is refused before any runWithTenant.
    await fx.inApp(() => bus.emit('invoice.paid', { id: 4 }, { tenantId: 'acme' }))
    expect(fx.logger.messages('warn')).toContain(
      'webhooks: an event with a malformed tenant id was not sent',
    )
    // A switch inside an open transaction is refused.
    await fx.inApp(() =>
      fx.connection.transaction(async () => {
        await bus.emit('invoice.paid', { id: 5 }, { tenantId: TENANT_A })
      }),
    )
    expect(fx.logger.messages('warn')).toContain(
      'webhooks: an event was not sent (its tenant differs inside a transaction)',
    )
    expect(fx.http.recorded()).toHaveLength(1)
  })

  it("uses the context's tenant for tenant: 'context', and drops events with no tenant at all", async () => {
    const fx = await webhooksApp({ tenancy: true, settings })
    await endpoint(fx, { url: 'https://a.example.com/in', events: ['order.placed'] }, TENANT_A)
    const bus = busOf(fx)
    await fx.inApp(() => bus.emit('order.placed', { id: 1 }), TENANT_A)
    expect(fx.http.recorded().map((r) => r.url)).toEqual(['https://a.example.com/in'])
    await fx.inApp(() => bus.emit('order.placed', { id: 2 }))
    expect(fx.http.recorded()).toHaveLength(1)
    expect(fx.logger.messages('debug')).toContain(
      'webhooks: an event without a tenant was not sent',
    )
  })
})

type Row = Record<string, unknown> & {
  save(): Promise<unknown>
  delete(): Promise<unknown>
}
type PostModel = { forceCreate(values: Record<string, unknown>): Promise<Row> }

describe('model events from the ORM', () => {
  it('sends the record picked to fields, changed filtered to fields, and soft', async () => {
    const fx = await webhooksApp({
      settings: {
        events: {
          'post.created': {},
          'post.updated': { fields: ['id', 'title'] },
          'post.deleted': { fields: ['id'] },
        },
      },
    })
    await endpoint(fx, { events: ['post.created', 'post.updated', 'post.deleted'] })
    const Post = (Model as unknown as (table: string) => PostModel)('posts')
    await fx.inApp(async () => {
      const post = await Post.forceCreate({ title: 'Hi', secret_note: 'internal' })
      post['title'] = 'Hello'
      post['secret_note'] = 'still internal'
      await post.save()
      await post.delete()
    })
    const bodies = sent(fx)
    expect(bodies.map((b) => b.type)).toEqual(['post.created', 'post.updated', 'post.deleted'])
    // Without fields: only the id.
    expect(bodies[0]?.data).toEqual({ id: 1 })
    // Updated: listed fields, and only the listed columns among those that changed.
    expect(bodies[1]?.data).toEqual({ id: 1, title: 'Hello', changed: ['title'] })
    expect(bodies[2]?.data).toEqual({ id: 1, soft: false })
    expect(JSON.stringify(bodies)).not.toContain('internal')
  })
})

describe('listener costs and failures', () => {
  it('caches a tenant’s subscriptions for 30 s, and this process’s writes clear it', async () => {
    const fx = await webhooksApp()
    const { id } = await endpoint(fx)
    const bus = busOf(fx)
    const emit = (type: string) => fx.inApp(() => bus.emit(type, { id: 1 }))
    const setDisabled = (reason: string | null) =>
      runWithoutTenant('test', () =>
        fx.connection.run(
          unsafeRaw('test', sql`UPDATE webhook_endpoints SET disabled_reason = ${reason}`),
        ),
      )
    // Another process disables the endpoint (a direct write this process doesn't see).
    await setDisabled('manual')
    await emit('invoice.paid') // nothing subscribed: the empty answer is cached
    await setDisabled(null) // another process re-enables it
    await emit('invoice.paid') // still the cached answer: no lookup, no delivery
    expect(fx.http.recorded()).toHaveLength(0)
    fx.clock.advance(30_001)
    await emit('invoice.paid') // the entry expired: looked up again
    expect(fx.http.recorded()).toHaveLength(1)
    // A write by this process clears the tenant's entry at once.
    await fx.inApp(() =>
      fx.service().updateEndpoint(id, { events: ['invoice.paid', 'invoice.refunded'] }),
    )
    await emit('invoice.refunded')
    expect(fx.http.recorded()).toHaveLength(2)
  })

  it('logs a listener slower than its 50 ms budget', async () => {
    const fx = await webhooksApp()
    await endpoint(fx)
    // On the sync connection the delivery runs inside the listener; this receiver takes 80 ms.
    fx.http.fake(() => {
      fx.clock.advance(80)
      return { status: 204 }
    })
    await fx.inApp(() => busOf(fx).emit('invoice.paid', { id: 1 }))
    const slow = fx.logger.entries.find(
      (e) => e.message === 'webhooks: the event listener took longer than its budget',
    )
    expect(slow?.fields).toMatchObject({ event: 'invoice.paid', ms: 80, budgetMs: 50 })
  })

  it('catches a listener error and logs only its name and code', async () => {
    const fx = await webhooksApp({
      settings: { events: { 'invoice.paid': {} }, delivery: { maxPayloadBytes: 1024 } },
    })
    await endpoint(fx)
    const result = (await fx.inApp(() =>
      busOf(fx).emit('invoice.paid', { note: 'secret-ish '.repeat(200) }),
    )) as { errors: readonly unknown[] }
    expect(result.errors).toEqual([])
    const failed = fx.logger.entries.find(
      (e) => e.message === 'webhooks: an event could not be queued for delivery',
    )
    expect(failed?.fields).toEqual({
      event: 'invoice.paid',
      error: 'WebhooksError',
      code: 'webhooks_payload_too_large',
    })
  })
})
