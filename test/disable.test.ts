/**
 * When an endpoint is disabled and how a manual retry continues (RFC-0035 §6.4, §8):
 *
 * - `consecutive_failures >= disableAfterFailures` **and** at least `disableAfterHours` since
 *   `max(last_success_at, registered_at)`: many failures within an hour keep the endpoint enabled,
 *   failures past the window disable it; a success restarts the window;
 * - `secret_unreadable` follows the same rule;
 * - `POST /deliveries/{id}/retry` grants a new series of `maxAttempts`: attempt numbers continue,
 *   the limit and the backoff count from the series start, and the retry is due at once.
 */
import { currentTenant, runWithoutTenant, sql, unsafeRaw } from '@strutvane/framework/database'
import { describe, expect, it } from 'vitest'
import { resolveSettings } from '../src/settings.ts'
import { WebhookStore } from '../src/store.ts'
import {
  ADMIN,
  actor,
  endpoint,
  HOUR,
  MINUTE,
  publicIdOf,
  type WebhooksApp,
  webhooksApp,
} from './helpers/app.ts'

async function endpointRow(fx: WebhooksApp): Promise<Record<string, unknown> | undefined> {
  return (await fx.rows('webhook_endpoints'))[0]
}

describe('the disable rule', () => {
  const settings = {
    events: { 'invoice.paid': {} },
    endpoints: { disableAfterFailures: 3 },
    delivery: { maxAttempts: 1 },
  }

  it('keeps an endpoint enabled through many failures within the window, and disables it past it', async () => {
    const fx = await webhooksApp({ settings })
    await endpoint(fx)
    fx.http.fake({ '*': { status: 500 } })
    // Ten failures in under an hour (a busy endpoint's short outage): still enabled.
    for (let i = 0; i < 10; i++) {
      await fx.inApp(() => fx.service().send('invoice.paid', { id: i }))
      fx.clock.advance(5 * MINUTE)
    }
    expect(await endpointRow(fx)).toMatchObject({ disabled_reason: null, consecutive_failures: 10 })
    // Just short of 24 hours since registration: still enabled.
    fx.clock.advance(24 * HOUR - 50 * MINUTE - 1)
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 98 }))
    expect(await endpointRow(fx)).toMatchObject({ disabled_reason: null })
    // Past 24 hours, still failing: disabled.
    fx.clock.advance(1)
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 99 }))
    expect(await endpointRow(fx)).toMatchObject({
      disabled_reason: 'failures',
      consecutive_failures: 12,
    })
  })

  it('counts the window from the last success, and needs the failure count too', async () => {
    const fx = await webhooksApp({ settings })
    await endpoint(fx)
    fx.clock.advance(48 * HOUR)
    fx.http.fake({ '*': { status: 200 } })
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
    fx.http.fake({ '*': { status: 500 } })
    for (let i = 0; i < 3; i++) await fx.inApp(() => fx.service().send('invoice.paid', { id: i }))
    // Registered long ago, but the last success was just now.
    expect(await endpointRow(fx)).toMatchObject({ disabled_reason: null, consecutive_failures: 3 })
    fx.clock.advance(24 * HOUR)
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 9 }))
    expect(await endpointRow(fx)).toMatchObject({ disabled_reason: 'failures' })
  })

  it('needs both sides: past the window with fewer failures stays enabled', async () => {
    const fx = await webhooksApp({ settings })
    await endpoint(fx)
    fx.clock.advance(100 * HOUR)
    fx.http.fake({ '*': { status: 500 } })
    for (let i = 0; i < 2; i++) await fx.inApp(() => fx.service().send('invoice.paid', { id: i }))
    expect(await endpointRow(fx)).toMatchObject({ disabled_reason: null, consecutive_failures: 2 })
  })

  it('applies the same rule to an unreadable secret', async () => {
    const fx = await webhooksApp({
      settings: {
        events: { 'invoice.paid': {} },
        endpoints: { disableAfterFailures: 2, disableAfterHours: 2 },
        delivery: { maxAttempts: 1 },
      },
    })
    await endpoint(fx)
    await fx.inApp(() =>
      runWithoutTenant('test', () =>
        fx.connection.run(unsafeRaw('test', sql`UPDATE webhook_endpoints SET secret = ${'x'}`)),
      ),
    )
    for (let i = 0; i < 4; i++) await fx.inApp(() => fx.service().send('invoice.paid', { id: i }))
    expect(await endpointRow(fx)).toMatchObject({ disabled_reason: null })
    fx.clock.advance(2 * HOUR)
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 9 }))
    expect(await endpointRow(fx)).toMatchObject({ disabled_reason: 'secret_unreadable' })
  })

  it('validates disableAfterHours (1 to 720, default 24)', () => {
    expect(resolveSettings({}).endpoints.disableAfterHours).toBe(24)
    expect(
      resolveSettings({ endpoints: { disableAfterHours: 720 } }).endpoints.disableAfterHours,
    ).toBe(720)
    for (const bad of [0, 721, 1.5, '24'])
      expect(() => resolveSettings({ endpoints: { disableAfterHours: bad } })).toThrow(
        /endpoints\.disableAfterHours/,
      )
  })
})

describe('manual retry', () => {
  it('grants a new series of maxAttempts: numbers continue, the limit and backoff restart', async () => {
    const fx = await webhooksApp({
      settings: {
        events: { 'invoice.paid': {} },
        delivery: { maxAttempts: 2, backoff: [60, 3600] },
      },
    })
    await endpoint(fx)
    fx.http.fake({ '*': { status: 500 } })
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
    fx.clock.advance(2 * MINUTE)
    await fx.inApp(() => fx.service().sweep())
    let [delivery] = await fx.rows('webhook_deliveries')
    expect(delivery).toMatchObject({ status: 'failed', attempts: 2, series_start: 0 })
    // The retry (inline on the sync connection): attempt 3 is the new series' first.
    const retried = await fx.json(
      'POST',
      `/api/_webhooks/deliveries/${await publicIdOf(fx, 'webhook_deliveries', 1)}/retry`,
      {
        actor: actor('1', ADMIN),
      },
    )
    expect(retried.status).toBe(202)
    ;[delivery] = await fx.rows('webhook_deliveries')
    expect(delivery).toMatchObject({ status: 'pending', attempts: 3, series_start: 2 })
    // The backoff starts over: 60 s (±10 %), not the second step's hour.
    const wait = Number(delivery?.['next_attempt_at']) - fx.clock.now()
    expect(wait).toBeGreaterThanOrEqual(54_000)
    expect(wait).toBeLessThanOrEqual(66_000)
    fx.clock.advance(2 * MINUTE)
    await fx.inApp(() => fx.service().sweep())
    ;[delivery] = await fx.rows('webhook_deliveries')
    expect(delivery).toMatchObject({ status: 'failed', attempts: 4, series_start: 2 })
    expect((await fx.rows('webhook_attempts')).map((row) => row['attempt'])).toEqual([1, 2, 3, 4])
  })

  it('makes the delivery due at once', async () => {
    const fx = await webhooksApp({
      settings: { events: { 'invoice.paid': {} }, delivery: { maxAttempts: 1 } },
    })
    await endpoint(fx)
    fx.http.fake({ '*': { status: 500 } })
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
    fx.clock.advance(HOUR)
    const store = new WebhookStore({ tenant: () => currentTenant() })
    expect(await fx.inApp(() => store.requeue('1', fx.clock.now()))).toBe(true)
    expect((await fx.rows('webhook_deliveries'))[0]).toMatchObject({
      status: 'pending',
      next_attempt_at: fx.clock.now(),
      series_start: 1,
      finished_at: null,
    })
    // Only failed or cancelled deliveries can be retried.
    expect(await fx.inApp(() => store.requeue('1', fx.clock.now()))).toBe(false)
  })
})
