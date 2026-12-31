/**
 * Delivery jobs on a real queue (the framework's queue manager over a recording in-memory driver),
 * RFC-0035 §6.1 step 2 and §6.6:
 *
 * - jobs go to the `webhooks` queue by default, and their payload is only
 *   `{ deliveryId, tenantId }`: never the body, the URL or the secret;
 * - a worker runs the job inside that tenant (row-level security applies on PGlite);
 * - a burst puts at most the tenant's cap of jobs on the queue; the rest are handed on one per
 *   finished attempt;
 * - a job whose payload is malformed, names no valid tenant, or disagrees with the tenant the
 *   queue restored is skipped (logged), never run elsewhere.
 */

import {
  MemoryQueueDriver,
  QueueManagerToken,
  registerQueueDriver,
} from '@strutvane/framework/queue'
import { describe, expect, it } from 'vitest'
import {
  DELIVERY_JOB_MAX_TIMEOUT_SECONDS,
  deliveryJobTimeout,
  runDeliveryJob,
} from '../src/provider.ts'
import {
  DEFAULT_SETTINGS,
  type EngineName,
  endpoint,
  MemoryLogger,
  TENANT_A,
  TENANT_B,
  type WebhooksApp,
  webhooksApp,
} from './helpers/app.ts'

/** The in-memory driver, keeping a copy of every pushed payload. */
class RecordingDriver extends MemoryQueueDriver {
  readonly pushed: { queue: string; payload: string }[] = []
  override push(
    queue: string,
    payload: string,
    options?: Parameters<MemoryQueueDriver['push']>[2],
  ) {
    this.pushed.push({ queue, payload })
    return super.push(queue, payload, options)
  }
}

async function queuedApp(
  engine: EngineName,
  settings?: Readonly<Record<string, unknown>>,
): Promise<{ fx: WebhooksApp; driver: RecordingDriver }> {
  let driver: RecordingDriver | undefined
  const fx = await webhooksApp({
    engine,
    tenancy: true,
    runtimeRole: engine === 'pglite',
    // The webhook jobs go to the recording connection; the app's default stays sync (its ledgers
    // live in memory then, so the suite needs no queue tables).
    settings: {
      ...(settings ?? DEFAULT_SETTINGS),
      delivery: {
        ...((settings?.['delivery'] as Record<string, unknown> | undefined) ?? {}),
        connection: 'rec',
      },
    },
    config: { queue: { default: 'sync', connections: { rec: { driver: 'recording' } } } },
    before: (app) =>
      registerQueueDriver(app.container, 'recording', (_config, deps) => {
        driver = new RecordingDriver({ clock: deps.clock })
        return driver
      }),
  })
  const manager = fx.app.make(QueueManagerToken)
  manager.connection('rec') // build the driver
  if (driver === undefined) throw new Error('the recording driver was not built')
  return { fx, driver }
}

/** The job data inside a pushed envelope. */
function dataOf(payload: string): Record<string, unknown> {
  const find = (value: unknown): Record<string, unknown> | undefined => {
    if (typeof value !== 'object' || value === null) return undefined
    const record = value as Record<string, unknown>
    if ('deliveryId' in record) return record
    for (const inner of Object.values(record)) {
      const found = find(
        typeof inner === 'string' && inner.startsWith('{') ? JSON.parse(inner) : inner,
      )
      if (found !== undefined) return found
    }
    return undefined
  }
  return find(JSON.parse(payload)) ?? {}
}

/** Run every job on the queue, as a worker would. The largest queue size seen. */
async function work(fx: WebhooksApp, driver: RecordingDriver): Promise<number> {
  const manager = fx.app.make(QueueManagerToken)
  let largest = 0
  for (let turn = 0; turn < 200; turn += 1) {
    largest = Math.max(largest, await driver.size('webhooks'))
    const result = await fx.app.run(() => manager.processNext('rec', ['webhooks']))
    if (result === undefined) return largest
  }
  throw new Error('the queue did not drain')
}

describe.each<EngineName>(['sqlite', 'pglite'])('delivery jobs on %s', (engine) => {
  it('carry only { deliveryId, tenantId } on the webhooks queue, and run inside that tenant', async () => {
    const { fx, driver } = await queuedApp(engine)
    const a = await endpoint(fx, { url: 'https://a.example.com/in' }, TENANT_A)
    await endpoint(fx, { url: 'https://b.example.com/in' }, TENANT_B)
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 7, total: 99 }), TENANT_A)
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 8, total: 1 }), TENANT_B)
    expect(driver.pushed.map((p) => p.queue)).toEqual(['webhooks', 'webhooks'])
    const [first, second] = driver.pushed.map((p) => dataOf(p.payload))
    expect(first).toEqual({ deliveryId: '1', tenantId: TENANT_A })
    expect(second?.['tenantId']).toBe(TENANT_B)
    for (const { payload } of driver.pushed) {
      expect(payload).not.toContain('a.example.com')
      expect(payload).not.toContain('invoice.paid')
      expect(payload).not.toContain('"total"')
      expect(payload).not.toContain(a.secret.slice(6))
    }
    // Nothing was sent at dispatch: the workers send, each inside the job's tenant.
    expect(fx.http.recorded()).toHaveLength(0)
    await work(fx, driver)
    expect(
      fx.http
        .recorded()
        .map((r) => r.url)
        .sort(),
    ).toEqual(['https://a.example.com/in', 'https://b.example.com/in'])
    expect(
      (await fx.rows('webhook_deliveries', TENANT_A)).filter((r) => r['tenant_id'] === TENANT_A),
    ).toEqual([expect.objectContaining({ status: 'succeeded' })])
  })
})

describe('a burst on a real queue', () => {
  it('puts at most the cap of jobs on the queue, and drains the rest by hand-off', async () => {
    const { fx, driver } = await queuedApp('sqlite', {
      events: { 'invoice.paid': {} },
      delivery: { maxInFlightPerTenant: 3 },
    })
    await endpoint(fx, {}, TENANT_A)
    for (let i = 0; i < 12; i++)
      await fx.inApp(() => fx.service().send('invoice.paid', { id: i }), TENANT_A)
    expect(driver.pushed).toHaveLength(3)
    const deferred = (await fx.rows('webhook_deliveries', TENANT_A)).filter(
      (r) => r['deferred_at'] !== null,
    )
    expect(deferred).toHaveLength(9)
    const largest = await work(fx, driver)
    expect(largest).toBeLessThanOrEqual(3)
    expect(driver.pushed).toHaveLength(12)
    const rows = await fx.rows('webhook_deliveries', TENANT_A)
    expect(rows.every((r) => r['status'] === 'succeeded' && r['deferred_at'] === null)).toBe(true)
  })
})

describe('the delivery job timeout on a real queue', () => {
  it('stays 5 s below the default retryAfter (90 s) whatever delivery.timeoutMs is', () => {
    expect(deliveryJobTimeout(1_000)).toBe(31)
    expect(deliveryJobTimeout(15_000)).toBe(45)
    expect(deliveryJobTimeout(50_000)).toBe(80)
    expect(deliveryJobTimeout(60_000)).toBe(DELIVERY_JOB_MAX_TIMEOUT_SECONDS)
    expect(DELIVERY_JOB_MAX_TIMEOUT_SECONDS + 5).toBeLessThan(90)
  })

  it('queues and delivers with the longest attempt timeout (60 s)', async () => {
    // A 90 s job timeout here was refused at dispatch (queue_timeout_not_below_retry_after): the
    // delivery waited for the sweep, and every send logged a warning.
    const { fx, driver } = await queuedApp('sqlite', {
      ...DEFAULT_SETTINGS,
      delivery: { timeoutMs: 60_000 },
    })
    await endpoint(fx, { url: 'https://a.example.com/in' }, TENANT_A)
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 7 }), TENANT_A)
    expect(fx.logger.messages('warn')).not.toContain(
      'webhooks: the delivery job could not be queued; the sweep sends it',
    )
    expect(driver.pushed).toHaveLength(1)
    await work(fx, driver)
    expect(fx.http.recorded().map((r) => r.url)).toEqual(['https://a.example.com/in'])
    expect(await fx.rows('webhook_deliveries', TENANT_A)).toEqual([
      expect.objectContaining({ status: 'succeeded' }),
    ])
  })
})

describe('runDeliveryJob', () => {
  const run = async (data: unknown, restored: string | undefined, tenancy = true) => {
    const logger = new MemoryLogger()
    const delivered: { id: string; tenant: string | undefined }[] = []
    const { currentTenant } = await import('@strutvane/framework/database')
    await runDeliveryJob(data, restored, {
      tenancy,
      logger,
      deliver: async (id) => {
        delivered.push({ id, tenant: currentTenant() })
      },
    })
    return { logger, delivered }
  }

  it('runs the delivery inside the payload’s tenant', async () => {
    const { delivered } = await run({ deliveryId: '4', tenantId: TENANT_A.toUpperCase() }, TENANT_A)
    expect(delivered).toEqual([{ id: '4', tenant: TENANT_A }])
    expect((await run({ deliveryId: '5', tenantId: TENANT_B }, undefined)).delivered).toEqual([
      { id: '5', tenant: TENANT_B },
    ])
  })

  it('skips malformed payloads, missing tenants and a tenant the queue disagrees with', async () => {
    for (const data of [
      undefined,
      null,
      'x',
      { deliveryId: 4 },
      { deliveryId: '0' },
      { id: '4' },
    ]) {
      const { logger, delivered } = await run(data, undefined)
      expect(delivered).toEqual([])
      expect(logger.messages('warn')).toEqual([
        'webhooks: a delivery job with a malformed payload was skipped',
      ])
    }
    const noTenant = await run({ deliveryId: '4', tenantId: 'acme' }, undefined)
    expect(noTenant.delivered).toEqual([])
    expect(noTenant.logger.messages('warn')).toEqual([
      'webhooks: a delivery job without a valid tenant was skipped',
    ])
    const mismatch = await run({ deliveryId: '4', tenantId: TENANT_A }, TENANT_B)
    expect(mismatch.delivered).toEqual([])
    expect(mismatch.logger.messages('warn')).toEqual([
      'webhooks: a delivery job’s tenant differs from the queue’s; skipped',
    ])
  })

  it('runs without a tenant when tenancy is off', async () => {
    expect((await run({ deliveryId: '4' }, undefined, false)).delivered).toEqual([
      { id: '4', tenant: undefined },
    ])
  })
})
