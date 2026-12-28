/**
 * Fairness and caps under concurrency, on SQLite and on PGlite (as a non-owner role, so
 * row-level security applies):
 *
 * - the per-tenant in-flight cap: a tenant whose receivers hold every claim it may have gets its
 *   extra deliveries deferred (not dropped, no attempt counted), while another tenant's deliveries
 *   go out at once;
 * - the endpoint cap holds under concurrent creates (slots with a unique index);
 * - the retry and prune commands visit every tenant with endpoints without `--tenant`.
 */
import { runWithoutTenant, type SqlFragment, sql, unsafeRaw } from '@strutvane/framework/database'
import { describe, expect, it } from 'vitest'
import {
  type EngineName,
  endpoint,
  HOUR,
  TENANT_A,
  TENANT_B,
  type WebhooksApp,
  webhooksApp,
} from './helpers/app.ts'

async function exec(fx: WebhooksApp, statement: SqlFragment, tenant?: string): Promise<void> {
  await runWithoutTenant('test', () =>
    fx.connection.run(
      unsafeRaw('test', statement),
      tenant === undefined ? {} : { tenantId: tenant },
    ),
  )
}

type AnyCommand = { name: string; run(ctx: unknown): Promise<{ data: unknown }> }
const out = { success: () => undefined, info: () => undefined, warn: () => undefined }
function command(fx: WebhooksApp, name: string): AnyCommand {
  const found = fx.app.commands.find((c) => c.name === name)
  if (found === undefined) throw new Error(`${name} is not registered`)
  return found as unknown as AnyCommand
}

const ENGINES: { engine: EngineName; runtimeRole: boolean }[] = [
  { engine: 'sqlite', runtimeRole: false },
  { engine: 'pglite', runtimeRole: true },
]

describe.each(ENGINES)(
  'in-flight cap on $engine',
  { timeout: 120_000 },
  ({ engine, runtimeRole }) => {
    const settings = {
      events: { 'invoice.paid': {} },
      delivery: { maxInFlightPerTenant: 2, backoff: [60] },
    }

    it('defers a noisy tenant’s extra deliveries without starving another tenant', async () => {
      const fx = await webhooksApp({ engine, tenancy: true, runtimeRole, settings })
      await endpoint(fx, { url: 'https://slow.example.com/in' }, TENANT_A)
      await endpoint(fx, { url: 'https://fast.example.com/in' }, TENANT_B)
      fx.http.fake({ '*': { status: 500 } })
      for (let i = 0; i < 3; i++)
        await fx.inApp(() => fx.service().send('invoice.paid', { id: i }), TENANT_A)
      // Two of A's deliveries are being sent right now (a receiver that holds the connection).
      const held = fx.clock.now() + 10 * HOUR
      await exec(
        fx,
        sql`UPDATE webhook_deliveries SET status = ${'sending'}, claimed_until = ${held} WHERE id IN (1, 2)`,
        TENANT_A,
      )
      fx.clock.advance(HOUR)
      // A's third delivery is due, but A is at its cap: deferred, not attempted.
      expect(await fx.inApp(() => fx.service().sweep(), TENANT_A)).toEqual({
        attempted: 0,
        succeeded: 0,
      })
      const [third] = (await fx.rows('webhook_deliveries', TENANT_A)).filter(
        (r) => Number(r['id']) === 3,
      )
      expect(third).toMatchObject({ status: 'pending', attempts: 1 })
      const wait = Number(third?.['next_attempt_at']) - fx.clock.now()
      expect(wait).toBeGreaterThanOrEqual(15_000)
      expect(wait).toBeLessThanOrEqual(30_000)
      expect(fx.logger.messages('debug')).toContain(
        'webhooks: a delivery was deferred (tenant at its in-flight cap)',
      )
      // B is not held back by A.
      fx.http.fake({ '*': { status: 200 } })
      expect(
        (await fx.inApp(() => fx.service().send('invoice.paid', { id: 9 }), TENANT_B)).deliveries,
      ).toBe(1)
      expect(fx.http.recorded().at(-1)?.url).toBe('https://fast.example.com/in')
      expect(
        (await fx.rows('webhook_deliveries', TENANT_B)).find((r) => r['tenant_id'] === TENANT_B),
      ).toMatchObject({
        status: 'succeeded',
      })
      // A's receivers answer again: the deferred delivery goes out.
      await exec(
        fx,
        sql`UPDATE webhook_deliveries SET status = ${'failed'}, claimed_until = ${null} WHERE id IN (1, 2)`,
        TENANT_A,
      )
      fx.clock.advance(31_000)
      expect(await fx.inApp(() => fx.service().sweep(), TENANT_A)).toEqual({
        attempted: 1,
        succeeded: 1,
      })
    })

    it('does not count expired claims (a crashed worker) against the cap', async () => {
      const fx = await webhooksApp({ engine, tenancy: true, runtimeRole, settings })
      await endpoint(fx, {}, TENANT_A)
      fx.http.fake({ '*': { status: 500 } })
      for (let i = 0; i < 3; i++)
        await fx.inApp(() => fx.service().send('invoice.paid', { id: i }), TENANT_A)
      await exec(
        fx,
        sql`UPDATE webhook_deliveries SET status = ${'sending'}, claimed_until = ${fx.clock.now() + 1000} WHERE id IN (1, 2)`,
        TENANT_A,
      )
      fx.clock.advance(HOUR)
      fx.http.fake({ '*': { status: 200 } })
      expect(await fx.inApp(() => fx.service().sweep(), TENANT_A)).toEqual({
        attempted: 3,
        succeeded: 3,
      })
    })
  },
)

describe('in-flight cap settings', () => {
  it('counts the whole app without tenancy, and 0 turns the cap off', async () => {
    const capped = await webhooksApp({
      settings: { events: { 'invoice.paid': {} }, delivery: { maxInFlightPerTenant: 1 } },
    })
    await endpoint(capped)
    capped.http.fake({ '*': { status: 500 } })
    await capped.inApp(() => capped.service().send('invoice.paid', { id: 1 }))
    await capped.inApp(() => capped.service().send('invoice.paid', { id: 2 }))
    await exec(
      capped,
      sql`UPDATE webhook_deliveries SET status = ${'sending'}, claimed_until = ${capped.clock.now() + 10 * HOUR} WHERE id = 1`,
    )
    capped.clock.advance(HOUR)
    expect(await capped.inApp(() => capped.service().sweep())).toEqual({
      attempted: 0,
      succeeded: 0,
    })

    const open = await webhooksApp({
      settings: { events: { 'invoice.paid': {} }, delivery: { maxInFlightPerTenant: 0 } },
    })
    await endpoint(open)
    open.http.fake({ '*': { status: 500 } })
    await open.inApp(() => open.service().send('invoice.paid', { id: 1 }))
    await open.inApp(() => open.service().send('invoice.paid', { id: 2 }))
    await exec(
      open,
      sql`UPDATE webhook_deliveries SET status = ${'sending'}, claimed_until = ${open.clock.now() + 10 * HOUR} WHERE id = 1`,
    )
    open.clock.advance(HOUR)
    expect(await open.inApp(() => open.service().sweep())).toEqual({ attempted: 1, succeeded: 0 })
  })
})

describe.each(ENGINES)(
  'endpoint cap on $engine',
  { timeout: 120_000 },
  ({ engine, runtimeRole }) => {
    it('holds under concurrent creates, and a deleted endpoint frees its slot', async () => {
      const fx = await webhooksApp({
        engine,
        tenancy: true,
        runtimeRole,
        settings: { events: { 'invoice.paid': {} }, endpoints: { maxPerTenant: 2 } },
      })
      const results = await fx.inApp(
        () =>
          Promise.allSettled(
            Array.from({ length: 6 }, (_, i) =>
              fx.service().createEndpoint({
                url: `https://h${i}.example.com/in`,
                description: '',
                events: ['invoice.paid'],
              }),
            ),
          ),
        TENANT_A,
      )
      const won = results.filter((r) => r.status === 'fulfilled')
      expect(won).toHaveLength(2)
      for (const lost of results.filter((r) => r.status === 'rejected'))
        expect(lost.status === 'rejected' && lost.reason).toMatchObject({
          code: expect.stringMatching(/^webhooks_(limit_reached|conflict)$/),
        })
      const rows = await fx.rows('webhook_endpoints', TENANT_A)
      expect(rows.map((r) => Number(r['slot'])).sort()).toEqual([1, 2])
      // Another team has its own slots.
      await endpoint(fx, {}, TENANT_B)
      const first = won[0]?.status === 'fulfilled' ? won[0].value.endpoint.id : ''
      await fx.inApp(() => fx.service().deleteEndpoint(first), TENANT_A)
      await endpoint(fx, { url: 'https://again.example.com/in' }, TENANT_A)
      await expect(
        endpoint(fx, { url: 'https://over.example.com/in' }, TENANT_A),
      ).rejects.toMatchObject({
        code: 'webhooks_limit_reached',
      })
    })
  },
)

describe.each(ENGINES)(
  'tenant visits on $engine',
  { timeout: 120_000 },
  ({ engine, runtimeRole }) => {
    it('retry and prune visit every tenant with endpoints, skipping malformed list entries', async () => {
      const fx = await webhooksApp({
        engine,
        tenancy: true,
        runtimeRole,
        settings: { events: { 'invoice.paid': {} }, retentionDays: 1 },
      })
      await endpoint(fx, {}, TENANT_A)
      await endpoint(fx, {}, TENANT_A)
      await endpoint(fx, {}, TENANT_B)
      expect(await fx.inApp(() => fx.service().knownTenants())).toEqual([TENANT_A, TENANT_B])
      await exec(
        fx,
        sql`INSERT INTO webhook_tenants (tenant_key, registered_at) VALUES (${'not-a-uuid'}, ${0})`,
      )
      fx.http.fake({ '*': { status: 500 } })
      await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }), TENANT_A)
      await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }), TENANT_B)
      fx.clock.advance(HOUR)
      fx.http.fake({ '*': { status: 200 } })
      expect((await command(fx, 'webhooks:retry').run({ flags: {}, out })).data).toEqual({
        attempted: 3,
        succeeded: 3,
      })
      fx.clock.advance(48 * HOUR)
      expect((await command(fx, 'webhooks:prune').run({ flags: {}, out })).data).toEqual({
        deliveries: 3,
        receipts: 0,
      })
    })
  },
)
