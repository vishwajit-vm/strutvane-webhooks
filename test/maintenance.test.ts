/**
 * The tenant's due mark (`webhook_tenants.next_due_at`, RFC-0035 §4) and the maintenance
 * commands (§10, RFC-0029 §8.3), on SQLite and on PGlite as a non-owner role (RLS applies):
 *
 * - every write that makes a delivery due lowers the mark in the same transaction (a rolled-back
 *   send leaves no mark); the sweep resets it to the earliest pending attempt or live claim, and
 *   clears it when nothing waits; `webhooks:retry` visits only tenants whose mark has come;
 * - `webhooks:reseal` seals every secret again with the current key, idempotently, per tenant;
 *   unreadable secrets are counted and named by uuid only; expired previous secrets are cleared;
 * - `--resume-after` and the refusals around it.
 */

import { randomBytes } from 'node:crypto'
import { Encrypter, EncrypterToken, Keyring } from '@strutvane/framework'
import {
  currentTenant,
  runWithoutTenant,
  type SqlFragment,
  sql,
  unsafeRaw,
} from '@strutvane/framework/database'
import { describe, expect, it } from 'vitest'
import { verifySignature } from '../src/signature.ts'
import { WebhookStore } from '../src/store.ts'
import {
  APP_KEY,
  type EngineName,
  endpoint,
  HOUR,
  MINUTE,
  TENANT_A,
  TENANT_B,
  type WebhooksApp,
  webhooksApp,
} from './helpers/app.ts'

const ENGINES: { engine: EngineName; runtimeRole: boolean }[] = [
  { engine: 'sqlite', runtimeRole: false },
  { engine: 'pglite', runtimeRole: true },
]

type AnyCommand = { name: string; run(ctx: unknown): Promise<{ data: unknown }> }

function command(fx: WebhooksApp, name: string): AnyCommand {
  const found = fx.app.commands.find((c) => c.name === name)
  if (found === undefined) throw new Error(`${name} is not registered`)
  return found as unknown as AnyCommand
}

function recordingOut() {
  const lines: string[] = []
  return {
    lines,
    out: {
      success: (text: string) => lines.push(text),
      info: (text: string) => lines.push(text),
      warn: (text: string) => lines.push(text),
    },
  }
}

async function exec(fx: WebhooksApp, statement: SqlFragment, tenant?: string): Promise<void> {
  await runWithoutTenant('test', () =>
    fx.connection.run(
      unsafeRaw('test', statement),
      tenant === undefined ? {} : { tenantId: tenant },
    ),
  )
}

/** The tenant's due mark, or `null`. */
async function mark(fx: WebhooksApp, tenant: string): Promise<number | null> {
  const row = (await fx.rows('webhook_tenants')).find((r) => r['tenant_key'] === tenant)
  const value = row?.['next_due_at']
  return value === null || value === undefined ? null : Number(value)
}

describe.each(ENGINES)('due marks on $engine', { timeout: 180_000 }, ({ engine, runtimeRole }) => {
  it('lowers the mark with every write that makes a delivery due, and the sweep resets it', async () => {
    const fx = await webhooksApp({
      engine,
      tenancy: true,
      runtimeRole,
      settings: { events: { 'invoice.paid': {} }, delivery: { backoff: [300] } },
    })
    await endpoint(fx, {}, TENANT_A)
    await endpoint(fx, {}, TENANT_B)
    expect(await mark(fx, TENANT_A)).toBeNull()
    const start = fx.clock.now()
    // A send that rolls back leaves neither deliveries nor a mark: same transaction.
    await expect(
      fx.inApp(
        () =>
          new WebhookStore({ tenant: () => currentTenant() }).transaction(async () => {
            await fx.service().send('invoice.paid', { id: 1 })
            throw new Error('rolled back')
          }),
        TENANT_A,
      ),
    ).rejects.toThrow('rolled back')
    expect(await fx.rows('webhook_deliveries', TENANT_A)).toHaveLength(0)
    expect(await mark(fx, TENANT_A)).toBeNull()
    // The insert marks "due now"; the failed attempt's reschedule can't move it later.
    fx.http.fake({ '*': { status: 500 } })
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }), TENANT_A)
    expect(await mark(fx, TENANT_A)).toBe(start)
    expect(await mark(fx, TENANT_B)).toBeNull()
    expect(await fx.inApp(() => fx.service().dueTenants())).toEqual([TENANT_A])
    // The sweep resets it to the earliest remaining attempt.
    fx.clock.advance(HOUR)
    await fx.inApp(() => fx.service().sweep(), TENANT_A)
    const [pending] = await fx.rows('webhook_deliveries', TENANT_A)
    expect(pending?.['status']).toBe('pending')
    expect(await mark(fx, TENANT_A)).toBe(Number(pending?.['next_attempt_at']))
    expect(await fx.inApp(() => fx.service().dueTenants())).toEqual([])
    fx.clock.advance(10 * MINUTE)
    expect(await fx.inApp(() => fx.service().dueTenants())).toEqual([TENANT_A])
    // Delivered: nothing waits, the mark is cleared.
    fx.http.fake({ '*': { status: 200 } })
    await fx.inApp(() => fx.service().sweep(), TENANT_A)
    expect(await mark(fx, TENANT_A)).toBeNull()
  })

  it('keeps a live claim marked (a crashed worker is taken over), and marks deferrals, hand-offs and manual retries', async () => {
    const fx = await webhooksApp({
      engine,
      tenancy: true,
      runtimeRole,
      settings: { events: { 'invoice.paid': {} }, delivery: { maxAttempts: 1 } },
    })
    await endpoint(fx, {}, TENANT_A)
    fx.http.fake({ '*': { status: 500 } })
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }), TENANT_A)
    await fx.inApp(() => fx.service().sweep(), TENANT_A)
    // Failed for good: nothing waits.
    expect(await mark(fx, TENANT_A)).toBeNull()
    const store = new WebhookStore({ tenant: () => currentTenant() })
    const now = fx.clock.now()
    // A manual retry: due now.
    expect(await fx.inApp(() => store.requeue('1', now), TENANT_A)).toBe(true)
    expect(await mark(fx, TENANT_A)).toBe(now)
    // A worker claims it and dies: the sweep keeps the tenant marked until the claim ends.
    const until = now + 2 * MINUTE
    await exec(
      fx,
      sql`UPDATE webhook_deliveries SET status = ${'sending'}, claimed_until = ${until}`,
      TENANT_A,
    )
    await fx.inApp(() => fx.service().sweep(), TENANT_A)
    expect(await mark(fx, TENANT_A)).toBe(until)
    // A deferral (over the in-flight cap) and the hand-off that takes it lower the mark.
    await exec(
      fx,
      sql`UPDATE webhook_deliveries SET status = ${'pending'}, claimed_until = ${null}, next_attempt_at = ${now}`,
      TENANT_A,
    )
    await exec(fx, sql`UPDATE webhook_tenants SET next_due_at = ${null}`)
    expect(await fx.inApp(() => store.defer('1', now, now + MINUTE), TENANT_A)).toBe(true)
    expect(await mark(fx, TENANT_A)).toBe(now + MINUTE)
    fx.clock.advance(1000)
    expect(await fx.inApp(() => store.takeDeferred(fx.clock.now()), TENANT_A)).toBe('1')
    expect(await mark(fx, TENANT_A)).toBe(fx.clock.now())
  })
})

describe('webhooks:retry and the due mark', () => {
  it('visits only due tenants; --tenant still visits a named one', async () => {
    const fx = await webhooksApp({ tenancy: true })
    await endpoint(fx, {}, TENANT_A)
    await endpoint(fx, {}, TENANT_B)
    fx.http.fake({ '*': { status: 500 } })
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }), TENANT_B)
    // A has an old, unmarked pending delivery (written outside the package): not visited.
    await exec(
      fx,
      sql`INSERT INTO webhook_deliveries (tenant_id, uuid, endpoint_id, event, message_id, payload, status, attempts, series_start, next_attempt_at, queued_at) VALUES (${TENANT_A}, ${'0193b2a4-c0de-7000-8000-0000000000d1'}, ${1}, ${'invoice.paid'}, ${'msg_0000000000000000000000000000000a'}, ${'{}'}, ${'pending'}, ${0}, ${0}, ${0}, ${0})`,
      TENANT_A,
    )
    fx.clock.advance(HOUR)
    fx.http.fake({ '*': { status: 200 } })
    const { out } = recordingOut()
    expect((await command(fx, 'webhooks:retry').run({ flags: {}, out })).data).toEqual({
      attempted: 1,
      succeeded: 1,
    })
    expect(
      (await command(fx, 'webhooks:retry').run({ flags: { tenant: TENANT_A }, out })).data,
    ).toEqual({ attempted: 1, succeeded: 1 })
  })
})

describe.each(ENGINES)(
  'webhooks:reseal on $engine',
  { timeout: 180_000 },
  ({ engine, runtimeRole }) => {
    it('seals every secret again with the current key, per tenant and idempotently', async () => {
      // The app's encrypter, switchable mid-test (the container refuses a rebind once resolved).
      let keys = new Encrypter(Keyring.from(APP_KEY))
      const switchable = new Proxy(keys, {
        get: (_target, property) => {
          const value: unknown = Reflect.get(keys, property)
          return typeof value === 'function' ? value.bind(keys) : value
        },
      })
      const fx = await webhooksApp({
        engine,
        tenancy: true,
        runtimeRole,
        settings: { events: { 'invoice.paid': {} }, secrets: { overlapHours: 2 } },
        before: (app) => app.container.value(EncrypterToken, switchable),
      })
      const a = await endpoint(fx, {}, TENANT_A)
      const b = await endpoint(fx, {}, TENANT_B)
      const rotated = await fx.inApp(() => fx.service().rotateSecret(a.id), TENANT_A)
      // The app key is rotated; the old one stays as a previous key.
      const next = `base64:${randomBytes(32).toString('base64')}`
      keys = new Encrypter(Keyring.from(next, APP_KEY))
      const { lines, out } = recordingOut()
      expect((await command(fx, 'webhooks:reseal').run({ flags: {}, out })).data).toEqual({
        endpoints: 2,
        resealed: 2,
        unreadable: 0,
        changed: 0,
      })
      expect(lines.at(-1)).toBe('Re-sealed the secrets of 2 of 2 endpoint(s) with the current key.')
      // The old key can go: both secrets of A and the secret of B still sign.
      keys = new Encrypter(Keyring.from(next))
      fx.http.fake({ '*': { status: 200 } })
      await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }), TENANT_A)
      await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }), TENANT_B)
      const [toA, toB] = fx.http.recorded()
      const verifies = (request: typeof toA, secret: string) =>
        request !== undefined &&
        verifySignature(
          [secret],
          request.headers.get('webhook-signature') ?? '',
          request.headers.get('webhook-id') ?? '',
          Number(request.headers.get('webhook-timestamp')),
          request.body ?? '',
        )
      expect(toA?.headers.get('webhook-signature')?.split(' ')).toHaveLength(2)
      expect(verifies(toA, rotated.secret)).toBe(true)
      expect(verifies(toA, a.secret)).toBe(true)
      expect(verifies(toB, b.secret)).toBe(true)
      // Idempotent: again, same result; the endpoints' changed_at is left alone.
      const before = (await fx.rows('webhook_endpoints')).map((row) => row['changed_at'])
      expect((await command(fx, 'webhooks:reseal').run({ flags: {}, out })).data).toMatchObject({
        resealed: 2,
      })
      expect((await fx.rows('webhook_endpoints')).map((row) => row['changed_at'])).toEqual(before)
    })
  },
)

describe('webhooks:reseal edge cases', () => {
  it('counts unreadable secrets by uuid only, keeps them, and clears expired previous secrets', async () => {
    const fx = await webhooksApp({
      settings: { events: { 'invoice.paid': {} }, secrets: { overlapHours: 1 } },
    })
    const a = await endpoint(fx)
    const b = await endpoint(fx)
    await fx.inApp(() => fx.service().rotateSecret(a.id))
    await exec(fx, sql`UPDATE webhook_endpoints SET secret = ${'tampered'} WHERE uuid = ${b.id}`)
    fx.clock.advance(HOUR + 1)
    const { lines, out } = recordingOut()
    expect((await command(fx, 'webhooks:reseal').run({ flags: {}, out })).data).toEqual({
      endpoints: 2,
      resealed: 1,
      unreadable: 1,
      changed: 0,
    })
    expect(lines.join('\n')).toContain('1 endpoint(s) have a secret no key opens')
    const rows = await fx.rows('webhook_endpoints')
    expect(rows[0]).toMatchObject({ previous_secret: null, previous_secret_until: null })
    expect(rows[1]?.['secret']).toBe('tampered')
    const warning = fx.logger.entries.find(
      (entry) => entry.message === 'webhooks: an endpoint secret could not be re-sealed',
    )
    expect(warning?.fields?.['endpoint']).toBe(rows[1]?.['uuid'])
    expect(JSON.stringify(fx.logger.entries)).not.toContain(a.secret)
  })

  it('re-seals the current secret when only the previous one is unreadable, and loses to a rotation', async () => {
    const fx = await webhooksApp({ settings: { events: { 'invoice.paid': {} } } })
    const a = await endpoint(fx)
    await fx.inApp(() => fx.service().rotateSecret(a.id))
    await exec(fx, sql`UPDATE webhook_endpoints SET previous_secret = ${'tampered'}`)
    const { out } = recordingOut()
    expect((await command(fx, 'webhooks:reseal').run({ flags: {}, out })).data).toMatchObject({
      resealed: 1,
      unreadable: 1,
    })
    expect((await fx.rows('webhook_endpoints'))[0]?.['previous_secret']).toBe('tampered')
    // A concurrent rotation changed the row after it was read: the rotation wins.
    const store = new WebhookStore({ tenant: () => currentTenant() })
    const [row] = await fx.rows('webhook_endpoints')
    expect(
      await fx.inApp(() =>
        store.resealEndpoint(
          a.id,
          { secret: 'not-the-stored-one', previousSecret: undefined },
          { secret: 'x', previousSecret: null, previousSecretUntil: null },
        ),
      ),
    ).toBe(false)
    expect((await fx.rows('webhook_endpoints'))[0]?.['secret']).toBe(row?.['secret'])
  })
})

describe('--resume-after', () => {
  it('needs a tenant id of the run, and tenancy', async () => {
    const tenancy = await webhooksApp({ tenancy: true })
    await endpoint(tenancy, {}, TENANT_A)
    const { out } = recordingOut()
    await expect(
      command(tenancy, 'webhooks:prune').run({ flags: { 'resume-after': 'nope' }, out }),
    ).rejects.toMatchObject({ code: 'webhooks_invalid_config' })
    await expect(
      command(tenancy, 'webhooks:reseal').run({ flags: { 'resume-after': TENANT_B }, out }),
    ).rejects.toMatchObject({ code: 'webhooks_invalid_config' })
    expect(
      (await command(tenancy, 'webhooks:reseal').run({ flags: { 'resume-after': TENANT_A }, out }))
        .data,
    ).toEqual({ endpoints: 0, resealed: 0, unreadable: 0, changed: 0 })
    const plain = await webhooksApp()
    await expect(
      command(plain, 'webhooks:prune').run({ flags: { 'resume-after': TENANT_A }, out }),
    ).rejects.toMatchObject({ code: 'webhooks_invalid_config' })
  })

  it('stops at the first failing tenant and names the last finished one', async () => {
    const fx = await webhooksApp({ tenancy: true })
    await endpoint(fx, {}, TENANT_A)
    await endpoint(fx, {}, TENANT_B)
    await exec(fx, sql`ALTER TABLE webhook_deliveries RENAME TO webhook_deliveries_gone`)
    const { lines, out } = recordingOut()
    await expect(command(fx, 'webhooks:prune').run({ flags: {}, out })).rejects.toMatchObject({
      code: 'webhooks_runs_failed',
    })
    expect(lines.join('\n')).toContain('No tenant finished')
    // Only one tenant is tried: the run stops at the first failure.
    expect(
      fx.logger
        .messages('error')
        .filter((m) => m === 'webhooks: a tenant run failed; the run stopped'),
    ).toHaveLength(1)
    // One named tenant: its own error.
    await expect(
      command(fx, 'webhooks:prune').run({ flags: { tenant: TENANT_A }, out }),
    ).rejects.not.toMatchObject({ code: 'webhooks_runs_failed' })
  })
})
