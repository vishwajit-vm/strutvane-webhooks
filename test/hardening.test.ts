/**
 * Regression tests from the 0.1 security review, each for its whole class:
 *
 * - idempotent fan-out on PostgreSQL (a duplicate among several endpoints must not abort the
 *   transaction) and on SQLite;
 * - draft rules in the `create` policy also hold for updates that change the URL or events;
 * - fan-out reads every subscribed endpoint, even past the current cap;
 * - concurrent secret rotations never hand out a secret that is not stored;
 * - pings are rate limited per endpoint;
 * - the database replay store works inside an app transaction on PostgreSQL;
 * - delivery work fails closed when the tables lost their tenant column.
 */
import { EncrypterToken } from '@strutvane/framework'
import { runWithoutTenant, sql, unsafeRaw } from '@strutvane/framework/database'
import { describe, expect, it } from 'vitest'
import { DatabaseReceiptStore } from '../src/incoming/receipts.ts'
import { SecretBox } from '../src/secrets.ts'
import { generateSecret, verifySignature } from '../src/signature.ts'
import {
  ADMIN,
  actor,
  type EngineName,
  endpoint,
  HOOK_URL,
  publicIdOf,
  TENANT_A,
  type WebhooksApp,
  webhooksApp,
} from './helpers/app.ts'

const BASE = '/api/_webhooks'
const admin = actor('1', ADMIN)

describe.each<EngineName>(['sqlite', 'pglite'])('idempotent fan-out on %s', (engine) => {
  it('re-sending one event id to several endpoints creates no duplicates and reaches a new endpoint', async () => {
    const fx = await webhooksApp({ engine })
    for (const host of ['a', 'b', 'c'])
      await endpoint(fx, { url: `https://${host}.example.com/in` })
    const id = '0193b2a4-c0de-7000-8000-0000000000aa'
    expect(
      (await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }, { idempotencyKey: id })))
        .deliveries,
    ).toBe(3)
    // A redelivered event: every insert is a duplicate.
    expect(
      (await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }, { idempotencyKey: id })))
        .deliveries,
    ).toBe(0)
    // A new endpoint since: the duplicates for the others must not stop its delivery.
    await endpoint(fx, { url: 'https://d.example.com/in' })
    expect(
      (await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }, { idempotencyKey: id })))
        .deliveries,
    ).toBe(1)
    const urls = fx.http.recorded().map((r) => r.url)
    expect(urls.sort()).toEqual([
      'https://a.example.com/in',
      'https://b.example.com/in',
      'https://c.example.com/in',
      'https://d.example.com/in',
    ])
  })
})

describe('policy draft rules on update', () => {
  async function created(fx: WebhooksApp): Promise<void> {
    const response = await fx.json('POST', `${BASE}/endpoints`, {
      actor: admin,
      body: { url: HOOK_URL, events: ['invoice.paid'] },
    })
    expect(response.status).toBe(201)
  }

  it('refuses a PATCH to a URL the create rule refuses, and leaves the endpoint as it was', async () => {
    const fx = await webhooksApp()
    await created(fx)
    const response = await fx.json(
      'PATCH',
      `${BASE}/endpoints/${await publicIdOf(fx, 'webhook_endpoints', 1)}`,
      {
        actor: admin,
        body: { url: 'https://denied.example.com/in' },
      },
    )
    expect(response.status).toBe(403)
    expect((await fx.rows('webhook_endpoints'))[0]?.['url']).toBe(HOOK_URL)
  })

  it('refuses a PATCH to events the create rule keeps for other roles', async () => {
    const fx = await webhooksApp()
    await created(fx)
    const refused = await fx.json(
      'PATCH',
      `${BASE}/endpoints/${await publicIdOf(fx, 'webhook_endpoints', 1)}`,
      {
        actor: admin,
        body: { events: ['invoice.paid', 'audit.logged'] },
      },
    )
    expect(refused.status).toBe(403)
    const owner = actor('9', [...ADMIN, 'webhook-owner'])
    const allowed = await fx.json(
      'PATCH',
      `${BASE}/endpoints/${await publicIdOf(fx, 'webhook_endpoints', 1)}`,
      {
        actor: owner,
        body: { events: ['invoice.paid', 'audit.logged'] },
      },
    )
    expect(allowed.status).toBe(200)
  })

  it('does not ask the create rule for changes that keep the URL and events', async () => {
    const fx = await webhooksApp()
    await created(fx)
    const response = await fx.json(
      'PATCH',
      `${BASE}/endpoints/${await publicIdOf(fx, 'webhook_endpoints', 1)}`,
      {
        actor: admin,
        body: { description: 'Renamed', enabled: false },
      },
    )
    expect(response.status).toBe(200)
  })
})

describe('fan-out past the cap', () => {
  it('sends to every subscribed endpoint, even when the team has more than maxPerTenant', async () => {
    const fx = await webhooksApp({
      settings: {
        events: { 'invoice.paid': {}, 'invoice.refunded': {} },
        endpoints: { maxPerTenant: 1 },
      },
    })
    await endpoint(fx, { url: 'https://a.example.com/in', events: ['invoice.refunded'] })
    // A second endpoint over the cap (a creation race, or a lowered cap).
    const uuid = '0193b2a4-c0de-7000-8000-00000000000b'
    await fx.create('webhook_endpoints', {
      uuid,
      url: 'https://b.example.com/in',
      description: '',
      events: JSON.stringify(['invoice.paid']),
      secret: new SecretBox(() => fx.app.make(EncrypterToken)).seal(generateSecret(), uuid),
      previous_secret: null,
      previous_secret_until: null,
      disabled_reason: null,
      consecutive_failures: 0,
      last_success_at: null,
      last_failure_at: null,
      registered_at: fx.clock.now(),
      changed_at: fx.clock.now(),
      slot: 99,
    })
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
    expect(fx.http.recorded().map((r) => r.url)).toEqual(['https://b.example.com/in'])
  })
})

describe('concurrent rotations', () => {
  it('lets one of two simultaneous rotations win and refuses the other with 409', async () => {
    const fx = await webhooksApp()
    const { id } = await endpoint(fx)
    const results = await fx.inApp(() =>
      Promise.allSettled([fx.service().rotateSecret(id), fx.service().rotateSecret(id)]),
    )
    const won = results.filter((r) => r.status === 'fulfilled')
    const lost = results.filter((r) => r.status === 'rejected')
    expect(won).toHaveLength(1)
    expect(lost).toHaveLength(1)
    expect(lost[0]?.status === 'rejected' && lost[0].reason).toMatchObject({
      code: 'webhooks_conflict',
      status: 409,
    })
    const secret = won[0]?.status === 'fulfilled' ? won[0].value.secret : ''
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
    const request = fx.http.recorded()[0]
    expect(
      verifySignature(
        [secret],
        request?.headers.get('webhook-signature') ?? '',
        request?.headers.get('webhook-id') ?? '',
        Number(request?.headers.get('webhook-timestamp')),
        request?.body ?? '',
      ),
    ).toBe(true)
  })

  it('still answers 404 for a missing endpoint', async () => {
    const fx = await webhooksApp()
    await expect(fx.inApp(() => fx.service().rotateSecret('42'))).rejects.toMatchObject({
      code: 'webhooks_not_found',
    })
  })
})

describe('ping rate limit', () => {
  it('allows one ping a minute per endpoint', async () => {
    const fx = await webhooksApp()
    await endpoint(fx, { url: 'https://a.example.com/in' })
    await endpoint(fx, { url: 'https://b.example.com/in' })
    expect(
      (
        await fx.json(
          'POST',
          `${BASE}/endpoints/${await publicIdOf(fx, 'webhook_endpoints', 1)}/ping`,
          { actor: admin },
        )
      ).status,
    ).toBe(202)
    const again = await fx.json(
      'POST',
      `${BASE}/endpoints/${await publicIdOf(fx, 'webhook_endpoints', 1)}/ping`,
      { actor: admin },
    )
    expect(again.status).toBe(429)
    expect(again.body['code']).toBe('webhooks_rate_limited')
    // Per endpoint, not per team.
    expect(
      (
        await fx.json(
          'POST',
          `${BASE}/endpoints/${await publicIdOf(fx, 'webhook_endpoints', 2)}/ping`,
          { actor: admin },
        )
      ).status,
    ).toBe(202)
    fx.clock.advance(61_000)
    expect(
      (
        await fx.json(
          'POST',
          `${BASE}/endpoints/${await publicIdOf(fx, 'webhook_endpoints', 1)}/ping`,
          { actor: admin },
        )
      ).status,
    ).toBe(202)
    expect(fx.http.recorded()).toHaveLength(3)
  })

  it('lets exactly one of several simultaneous pings through', async () => {
    const fx = await webhooksApp()
    const { id } = await endpoint(fx)
    const statuses = await Promise.all(
      Array.from({ length: 5 }, () =>
        fx.json('POST', `${BASE}/endpoints/${id}/ping`, { actor: admin }).then((r) => r.status),
      ),
    )
    expect(statuses.filter((status) => status === 202)).toHaveLength(1)
    expect(statuses.filter((status) => status === 429)).toHaveLength(4)
    expect(await fx.rows('webhook_deliveries')).toHaveLength(1)
  })
})

describe('replay store inside an app transaction on PostgreSQL', () => {
  it('reports a replay without aborting the surrounding transaction', async () => {
    const fx = await webhooksApp({ engine: 'pglite' })
    const store = new DatabaseReceiptStore()
    const now = fx.clock.now()
    const results = await fx.inApp(() =>
      fx.connection.transaction(async () => {
        const first = await store.remember('billing', 'msg_tx', now + 60_000, now)
        const replay = await store.remember('billing', 'msg_tx', now + 60_000, now)
        // The transaction is still usable after the unique violation.
        const other = await store.remember('billing', 'msg_tx2', now + 60_000, now)
        return [first, replay, other]
      }),
    )
    expect(results).toEqual([true, false, true])
    expect(await fx.rows('webhook_receipts')).toHaveLength(2)
  })
})

describe('tables without the tenant column in a tenancy app', () => {
  it('refuses delivery work instead of matching rows by id alone', async () => {
    const fx = await webhooksApp({ tenancy: true, migrationTenancy: false })
    await expect(fx.inApp(() => fx.service().deliver('1'), TENANT_A)).rejects.toMatchObject({
      code: 'webhooks_unavailable',
    })
    await runWithoutTenant('test', () => fx.connection.run(unsafeRaw('test', sql`SELECT 1`)))
  })
})
