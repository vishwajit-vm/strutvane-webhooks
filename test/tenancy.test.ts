/**
 * Tenant isolation, on SQLite (the ORM's tenant scope) and on PGlite with a non-owner runtime role
 * (PostgreSQL row-level security, ADR-0007): a team never sees, changes, pings, retries or sends to
 * another team's endpoints or deliveries, through the API, the service or the bus; work without a
 * tenant fails closed; the endpoint cap and the sweep are per team.
 */
import { EventBusToken } from '@strutvane/framework/core'
import { runWithoutTenant, sql, unsafeRaw } from '@strutvane/framework/database'
import { describe, expect, it } from 'vitest'
import type { WebhookBus } from '../src/service.ts'
import {
  ADMIN,
  actor,
  type EngineName,
  endpoint,
  HOUR,
  publicIds,
  TENANT_A,
  TENANT_B,
  type WebhooksApp,
  webhooksApp,
} from './helpers/app.ts'

const BASE = '/api/_webhooks'
const adminA = actor('1', ADMIN, TENANT_A)
const adminB = actor('2', ADMIN, TENANT_B)

describe.each<{ engine: EngineName; runtimeRole: boolean }>([
  { engine: 'sqlite', runtimeRole: false },
  { engine: 'pglite', runtimeRole: true },
])('tenancy on $engine', { timeout: 120_000 }, ({ engine, runtimeRole }) => {
  const make = (settings?: Record<string, unknown>) =>
    webhooksApp({
      engine,
      tenancy: true,
      runtimeRole,
      ...(settings === undefined ? {} : { settings }),
    })

  /** Every row: on PGlite the runtime role sees a tenant's rows only inside that tenant. */
  async function all(fx: WebhooksApp, table: string): Promise<Record<string, unknown>[]> {
    if (engine === 'sqlite') return fx.rows(table)
    return [...(await fx.rows(table, TENANT_A)), ...(await fx.rows(table, TENANT_B))]
  }

  async function twoTeams(fx: WebhooksApp) {
    const a = await endpoint(fx, { url: 'https://a.example.com/in' }, TENANT_A)
    const b = await endpoint(fx, { url: 'https://b.example.com/in' }, TENANT_B)
    return { a, b }
  }

  it('stores the tenant on every row', async () => {
    const fx = await make()
    await twoTeams(fx)
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }), TENANT_A)
    const endpoints = await all(fx, 'webhook_endpoints')
    expect(endpoints.map((r) => r['tenant_id'])).toEqual([TENANT_A, TENANT_B])
    expect((await all(fx, 'webhook_deliveries')).map((r) => r['tenant_id'])).toEqual([TENANT_A])
    expect((await all(fx, 'webhook_attempts')).map((r) => r['tenant_id'])).toEqual([TENANT_A])
  })

  it("sends a team's event only to that team's endpoints", async () => {
    const fx = await make()
    await twoTeams(fx)
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }), TENANT_A)
    expect(fx.http.recorded().map((r) => r.url)).toEqual(['https://a.example.com/in'])
    const bus = fx.app.make(EventBusToken) as unknown as WebhookBus
    // A bridged event goes to the team its tenantId names (the context alone is not enough
    // unless the catalogue says tenant: 'context').
    await fx.inApp(() => bus.emit('invoice.paid', { id: 2 }), TENANT_B)
    expect(fx.http.recorded()).toHaveLength(1)
    await fx.inApp(() => bus.emit('invoice.paid', { id: 2 }, { tenantId: TENANT_B }), TENANT_B)
    expect(fx.http.recorded().map((r) => r.url)).toEqual([
      'https://a.example.com/in',
      'https://b.example.com/in',
    ])
  })

  it("hides another team's endpoints and deliveries behind 404 through the API", async () => {
    const fx = await make()
    const { b } = await twoTeams(fx)
    await fx.inApp(() => fx.service().ping(b.id), TENANT_B)
    const [bDelivery] = await publicIds(fx, 'webhook_deliveries', TENANT_B)
    const listed = await fx.json('GET', `${BASE}/endpoints`, { actor: adminA })
    expect((listed.body['data'] as { url: string }[]).map((e) => e.url)).toEqual([
      'https://a.example.com/in',
    ])
    for (const [method, path] of [
      ['GET', `/endpoints/${b.id}`],
      ['PATCH', `/endpoints/${b.id}`],
      ['DELETE', `/endpoints/${b.id}`],
      ['POST', `/endpoints/${b.id}/rotate`],
      ['POST', `/endpoints/${b.id}/ping`],
      ['GET', `/deliveries/${bDelivery}`],
      ['POST', `/deliveries/${bDelivery}/retry`],
    ] as const) {
      const response = await fx.json(method, `${BASE}${path}`, {
        actor: adminA,
        ...(method === 'PATCH' ? { body: { enabled: false } } : {}),
      })
      expect(response.status, `${method} ${path}`).toBe(404)
    }
    expect(
      (await fx.json('GET', `${BASE}/deliveries?endpoint=${b.id}`, { actor: adminA })).body['data'],
    ).toEqual([])
    // B's endpoint is untouched.
    const own = await fx.json('GET', `${BASE}/endpoints/${b.id}`, { actor: adminB })
    expect(own.body['data']).toMatchObject({ enabled: true, url: 'https://b.example.com/in' })
  })

  it('refuses a signed-in user without a team (403), and service work without a tenant', async () => {
    const fx = await make()
    const noTeam = await fx.json('GET', `${BASE}/endpoints`, { actor: actor('3', ADMIN) })
    expect(noTeam.status).toBe(403)
    expect(noTeam.body['code']).toBe('webhooks_tenant_required')
    await expect(
      fx.inApp(() => fx.service().send('invoice.paid', { id: 1 })),
    ).rejects.toMatchObject({
      code: 'webhooks_tenant_required',
    })
    await expect(fx.inApp(() => fx.service().sweep())).rejects.toMatchObject({
      code: 'webhooks_tenant_required',
    })
  })

  it('counts the endpoint cap per team', async () => {
    const fx = await make({ events: { 'invoice.paid': {} }, endpoints: { maxPerTenant: 1 } })
    await twoTeams(fx)
    await expect(endpoint(fx, {}, TENANT_A)).rejects.toMatchObject({
      code: 'webhooks_limit_reached',
    })
  })

  it("sweeps only the current team's due deliveries", async () => {
    const fx = await make()
    await twoTeams(fx)
    fx.http.fake({ '*': { status: 500 } })
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }), TENANT_A)
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }), TENANT_B)
    fx.clock.advance(HOUR)
    expect(await fx.inApp(() => fx.service().sweep(), TENANT_A)).toEqual({
      attempted: 1,
      succeeded: 0,
    })
    const rows = await all(fx, 'webhook_deliveries')
    expect(rows.map((r) => [r['tenant_id'], r['attempts']])).toEqual([
      [TENANT_A, 2],
      [TENANT_B, 1],
    ])
  })

  it('keeps receipts global (a message id is the sender’s)', async () => {
    const fx = await make()
    const columns = await runWithoutTenant('test', () =>
      fx.connection.run(
        unsafeRaw(
          'test',
          engine === 'sqlite'
            ? sql`SELECT name FROM pragma_table_info('webhook_receipts')`
            : sql`SELECT column_name AS name FROM information_schema.columns WHERE table_name = 'webhook_receipts'`,
        ),
      ),
    )
    expect(columns.rows.map((r) => r['name'])).not.toContain('tenant_id')
  })
})

describe('row-level security on PGlite', { timeout: 120_000 }, () => {
  it('enables RLS on the tenant tables and hides other teams from raw SQL in a tenant context', async () => {
    const fx = await webhooksApp({ engine: 'pglite', tenancy: true, runtimeRole: true })
    await endpoint(fx, {}, TENANT_A)
    await endpoint(fx, {}, TENANT_B)
    const enabled = await runWithoutTenant('test', () =>
      fx.connection.run(
        unsafeRaw(
          'test',
          // The names are bound values: framework 0.8 refuses a no-tenant statement that names an
          // RLS-bound table (framework#188), and it reads the names in SQL text as tables.
          sql`SELECT relname, relrowsecurity FROM pg_class WHERE relname IN (${'webhook_endpoints'}, ${'webhook_deliveries'}, ${'webhook_attempts'}) ORDER BY relname`,
        ),
      ),
    )
    expect(enabled.rows.map((r) => r['relrowsecurity'])).toEqual([true, true, true])
    const seen = await fx.connection.run(
      unsafeRaw('test', sql`SELECT tenant_id FROM webhook_endpoints`),
      {
        tenantId: TENANT_A,
      },
    )
    expect(seen.rows.map((r) => r['tenant_id'])).toEqual([TENANT_A])
  })
})
