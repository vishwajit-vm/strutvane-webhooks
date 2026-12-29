/**
 * Fairness and caps under concurrency, on SQLite and on PGlite (as a non-owner role, so
 * row-level security applies):
 *
 * - the per-tenant in-flight cap: a tenant whose receivers hold every claim it may have gets its
 *   extra deliveries deferred (not dropped, no attempt counted), while another tenant's deliveries
 *   go out at once;
 * - with a queue that holds delayed jobs, a deferred backlog costs no job per waiting delivery:
 *   each finished attempt hands its slot to the oldest deferred delivery (one job), and the
 *   sweep queues at most a cap's worth per run;
 * - the endpoint cap holds under concurrent creates (slots with a unique index);
 * - the retry and prune commands visit every tenant with endpoints without `--tenant`.
 */

import { EncrypterToken } from '@strutvane/framework'
import {
  currentTenant,
  runWithoutTenant,
  type SqlFragment,
  sql,
  unsafeRaw,
} from '@strutvane/framework/database'
import { describe, expect, it } from 'vitest'
import { isTransientConflict } from '../src/errors.ts'
import { SecretBox } from '../src/secrets.ts'
import { type DeliveryJobs, WebhookService } from '../src/service.ts'
import { resolveSettings } from '../src/settings.ts'
import { WebhookStore } from '../src/store.ts'
import { ReceiptStoreToken } from '../src/tokens.ts'
import {
  type EngineName,
  endpoint,
  HOUR,
  MINUTE,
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
      expect(wait).toBeGreaterThanOrEqual(60_000)
      expect(wait).toBeLessThanOrEqual(120_000)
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
      fx.clock.advance(121_000)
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

    // Without tenancy the default is no cap (one app-wide cap would let one slow endpoint hold
    // every slot).
    const open = await webhooksApp({ settings: { events: { 'invoice.paid': {} } } })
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
    it('retry visits only tenants with deliveries due; prune visits every listed tenant and stops at a malformed entry', async () => {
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
      // Nothing sent yet: nothing due, so retry visits nobody.
      expect(await fx.inApp(() => fx.service().dueTenants())).toEqual([])
      await exec(
        fx,
        sql`INSERT INTO webhook_tenants (tenant_key, registered_at) VALUES (${'not-a-uuid'}, ${0})`,
      )
      fx.http.fake({ '*': { status: 500 } })
      await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }), TENANT_A)
      await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }), TENANT_B)
      fx.clock.advance(HOUR)
      expect(await fx.inApp(() => fx.service().dueTenants())).toEqual([TENANT_A, TENANT_B])
      fx.http.fake({ '*': { status: 200 } })
      expect((await command(fx, 'webhooks:retry').run({ flags: {}, out })).data).toEqual({
        attempted: 3,
        succeeded: 3,
      })
      // Everything delivered: the sweep cleared both marks.
      expect(await fx.inApp(() => fx.service().dueTenants())).toEqual([])
      fx.clock.advance(48 * HOUR)
      const warnings: string[] = []
      const watched = { ...out, warn: (text: string) => warnings.push(text) }
      await expect(
        command(fx, 'webhooks:prune').run({ flags: {}, out: watched }),
      ).rejects.toMatchObject({ code: 'webhooks_runs_failed' })
      // Both real tenants finished before the malformed entry stopped the run.
      expect(warnings.join(' ')).toContain(`--resume-after=${TENANT_B}`)
      expect(await fx.rows('webhook_deliveries')).toHaveLength(0)
      await exec(fx, sql`DELETE FROM webhook_tenants WHERE tenant_key = ${'not-a-uuid'}`)
      expect(
        (await command(fx, 'webhooks:prune').run({ flags: { 'resume-after': TENANT_B }, out }))
          .data,
      ).toEqual({ deliveries: 0, payloads: 0, receipts: 0 })
    })
  },
)

/** A service like the provider's, over a recording queue that holds delayed jobs. */
function queuedService(fx: WebhooksApp, cap: number): { service: WebhookService; queue: string[] } {
  const queue: string[] = []
  const jobs: DeliveryJobs = {
    async now(id) {
      queue.push(id)
    },
    async later(id) {
      queue.push(id)
    },
    delays: () => true,
  }
  const service = new WebhookService({
    settings: resolveSettings({
      events: { 'invoice.paid': {} },
      delivery: { maxInFlightPerTenant: cap },
    }),
    store: new WebhookStore({ tenant: () => currentTenant() }),
    box: new SecretBox(() => fx.app.make(EncrypterToken)),
    http: () => fx.http,
    bus: () => undefined,
    jobs,
    now: () => fx.clock.now(),
    ids: () => crypto.randomUUID(),
    logger: fx.logger,
    tenancy: true,
    receipts: () => fx.app.make(ReceiptStoreToken),
    random: () => 0,
  })
  return { service, queue }
}

describe.each(ENGINES)(
  'deferred backlog on $engine',
  { timeout: 180_000 },
  ({ engine, runtimeRole }) => {
    it('queues only the free capacity at creation, and drains oldest first one hand-off at a time', async () => {
      const fx = await webhooksApp({ engine, tenancy: true, runtimeRole })
      await endpoint(fx, {}, TENANT_A)
      const { service, queue } = queuedService(fx, 2)
      const backlog = 30
      fx.http.fake({ '*': { status: 200 } })
      for (let i = 0; i < backlog; i++)
        await fx.inApp(() => service.send('invoice.paid', { id: i }), TENANT_A)
      // A burst never puts more than a cap's worth of jobs on the queue: the rest wait deferred.
      expect(queue).toEqual(['1', '2'])
      let rows = await fx.rows('webhook_deliveries', TENANT_A)
      expect(rows.filter((r) => r['deferred_at'] !== null)).toHaveLength(backlog - 2)
      // While the two queued jobs are still waiting, another send queues nothing more.
      const more = await fx.inApp(() => service.send('invoice.paid', { id: 99 }), TENANT_A)
      expect(more).toMatchObject({ deliveries: 1, deferred: 1 })
      expect(queue).toEqual(['1', '2'])
      // The workers run the queue: each finished attempt hands its slot to the oldest deferred
      // delivery (one job), so the queue never holds more than the cap.
      let jobs = 0
      let longest = 0
      while (queue.length > 0) {
        longest = Math.max(longest, queue.length)
        const id = queue.shift() ?? ''
        jobs += 1
        await fx.inApp(() => service.deliver(id), TENANT_A)
      }
      expect(longest).toBeLessThanOrEqual(2)
      expect(jobs).toBe(backlog + 1) // one job per delivery, none per waiting
      rows = await fx.rows('webhook_deliveries', TENANT_A)
      expect(rows.filter((r) => r['status'] === 'succeeded')).toHaveLength(backlog + 1)
      expect(rows.every((r) => r['deferred_at'] === null)).toBe(true)
      const sentIds = fx.http
        .recorded()
        .map((request) => Number(JSON.parse(String(request.body))['data']['id']))
      expect(sentIds).toEqual([...sentIds].sort((a, b) => a - b))
    })

    it('does not grow a backed-up queue: the sweep re-queues only overdue work, a cap per run', async () => {
      const fx = await webhooksApp({ engine, tenancy: true, runtimeRole })
      await endpoint(fx, {}, TENANT_A)
      const { service, queue } = queuedService(fx, 3)
      fx.http.fake({ '*': { status: 200 } })
      for (let i = 0; i < 12; i++)
        await fx.inApp(() => service.send('invoice.paid', { id: i }), TENANT_A)
      // The workers never run: the jobs just sit there. Hand every delivery a job of its own
      // (as if each had been queued), then sweep three times a minute apart.
      await exec(fx, sql`UPDATE webhook_deliveries SET deferred_at = ${null}`, TENANT_A)
      queue.length = 0
      // Not overdue yet (a healthy queue claims them within an attempt): nothing re-queued.
      await fx.inApp(() => service.sweep(), TENANT_A)
      expect(queue).toHaveLength(0)
      for (let run = 0; run < 3; run++) {
        fx.clock.advance(2 * MINUTE)
        await fx.inApp(() => service.sweep(), TENANT_A)
      }
      // At most a cap's worth per run, not one more job per waiting delivery per run.
      expect(queue.length).toBeLessThanOrEqual(3 * 3)
      expect(fx.http.recorded()).toHaveLength(0)
    })

    it('defers queued jobs that meet a full cap, and the sweep queues at most a cap per run', async () => {
      const fx = await webhooksApp({ engine, tenancy: true, runtimeRole })
      await endpoint(fx, {}, TENANT_A)
      const { service, queue } = queuedService(fx, 2)
      fx.http.fake({ '*': { status: 200 } })
      for (let i = 0; i < 6; i++)
        await fx.inApp(() => service.send('invoice.paid', { id: i }), TENANT_A)
      expect(queue).toEqual(['1', '2'])
      // Two attempts in flight elsewhere hold both slots (a receiver that holds the connection):
      // the queued jobs meet a full cap and are deferred too, and queue nothing more.
      await exec(
        fx,
        sql`UPDATE webhook_deliveries SET status = ${'sending'}, claimed_until = ${fx.clock.now() + HOUR}, deferred_at = ${null} WHERE id IN (3, 4)`,
        TENANT_A,
      )
      for (const id of queue.splice(0)) await fx.inApp(() => service.deliver(id), TENANT_A)
      expect(queue).toEqual([])
      expect(fx.http.recorded()).toHaveLength(0)
      // The slots free up; the sweep, the backstop, queues at most the cap.
      await exec(
        fx,
        sql`UPDATE webhook_deliveries SET status = ${'succeeded'}, claimed_until = ${null} WHERE id IN (3, 4)`,
        TENANT_A,
      )
      fx.clock.advance(2 * 60_000 + 1)
      expect(await fx.inApp(() => service.sweep(), TENANT_A)).toEqual({
        attempted: 0,
        succeeded: 0,
        queued: 2,
      })
      while (queue.length > 0) {
        const id = queue.shift() ?? ''
        await fx.inApp(() => service.deliver(id), TENANT_A)
      }
      const rows = await fx.rows('webhook_deliveries', TENANT_A)
      expect(rows.filter((r) => r['status'] === 'succeeded')).toHaveLength(6)
    })
  },
)

describe('lost lock races', () => {
  it('recognises deadlocks and serialization failures on the error or its causes', () => {
    const wrapped = new Error('statement failed', {
      cause: Object.assign(new Error('Deadlock found'), { code: 'ER_LOCK_DEADLOCK' }),
    })
    expect(isTransientConflict(wrapped)).toBe(true)
    expect(isTransientConflict(Object.assign(new Error('x'), { code: '40P01' }))).toBe(true)
    expect(isTransientConflict(Object.assign(new Error('x'), { errno: 1213 }))).toBe(true)
    expect(isTransientConflict(Object.assign(new Error('x'), { code: '23505' }))).toBe(false)
    expect(isTransientConflict('40001')).toBe(false)
  })
})

describe('command runs across tenants', () => {
  const TENANT_C = '0b7f1d2e-3c4a-4b5c-8d6e-7f8091a2b3c4'
  const TENANT_D = '1c8e2f3a-4d5b-4c6d-9e7f-8091a2b3c4d5'

  it('stop at the time budget; the next run goes on', async () => {
    const fx = await webhooksApp({ tenancy: true })
    for (const tenant of [TENANT_A, TENANT_B, TENANT_C]) {
      await endpoint(fx, {}, tenant)
      fx.http.fake({ '*': { status: 500 } })
      await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }), tenant)
    }
    fx.clock.advance(HOUR)
    // Each receiver takes 50 s: after the first tenant the run is past its 45 s budget.
    fx.http.fake(() => {
      fx.clock.advance(50_000)
      return { status: 200 }
    })
    expect((await command(fx, 'webhooks:retry').run({ flags: {}, out })).data).toEqual({
      attempted: 1,
      succeeded: 1,
    })
    expect(fx.logger.messages('warn')).toContain(
      'webhooks: the run stopped at its time budget; the next run goes on',
    )
    // The sweep itself stops at a deadline too.
    expect(await fx.inApp(() => fx.service().sweep(undefined, fx.clock.now()), TENANT_A)).toEqual({
      attempted: 0,
      succeeded: 0,
    })
  })

  it('fail the command when tenants fail, and stop after repeated failures', async () => {
    const fx = await webhooksApp({ tenancy: true })
    await endpoint(fx, {}, TENANT_A)
    await endpoint(fx, {}, TENANT_B)
    for (const tenant of [TENANT_C, TENANT_D])
      await exec(
        fx,
        sql`INSERT INTO webhook_tenants (tenant_key, registered_at) VALUES (${tenant}, ${0})`,
      )
    // Every tenant has work due (retry visits only those).
    await exec(fx, sql`UPDATE webhook_tenants SET next_due_at = ${0}`)
    // The deliveries table is gone (a broken database): every tenant's run fails.
    await exec(fx, sql`ALTER TABLE webhook_deliveries RENAME TO webhook_deliveries_gone`)
    await expect(command(fx, 'webhooks:retry').run({ flags: {}, out })).rejects.toMatchObject({
      code: 'webhooks_runs_failed',
    })
    expect(fx.logger.messages('error')).toContain(
      'webhooks: the run stopped after repeated failures',
    )
    expect(
      fx.logger.messages('error').filter((m) => m === 'webhooks: a tenant run failed'),
    ).toHaveLength(3)
    await expect(command(fx, 'webhooks:prune').run({ flags: {}, out })).rejects.toMatchObject({
      code: 'webhooks_runs_failed',
    })
    // One named tenant: its own error, as before.
    await expect(
      command(fx, 'webhooks:retry').run({ flags: { tenant: TENANT_A }, out }),
    ).rejects.not.toMatchObject({ code: 'webhooks_runs_failed' })
  })
})
