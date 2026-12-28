/**
 * The admin API through the real HTTP kernel: authentication, deny-by-default authorization, the
 * secret shown once, strict queries and bodies, the list shape the screens read, enumeration, the
 * endpoint cap and the failure answers.
 */
import { describe, expect, it } from 'vitest'
import { verifySignature } from '../src/signature.ts'
import { ADMIN, actor, HOOK_URL, type WebhooksApp, webhooksApp } from './helpers/app.ts'

const BASE = '/api/_webhooks'
const admin = actor('1', ADMIN)
const viewer = actor('2', ['webhook-viewer'])
const member = actor('3', ['member'])

async function create(fx: WebhooksApp, body: Record<string, unknown> = {}) {
  return fx.json('POST', `${BASE}/endpoints`, {
    actor: admin,
    body: { url: HOOK_URL, description: 'Billing', events: ['invoice.paid'], ...body },
  })
}

describe('admin API', () => {
  it('creates an endpoint and shows its secret once', async () => {
    const fx = await webhooksApp()
    const created = await create(fx)
    expect(created.status).toBe(201)
    expect(created.headers.get('cache-control')).toBe('no-store')
    expect(created.headers.get('x-content-type-options')).toBe('nosniff')
    const secret = String(created.body['secret'])
    expect(secret).toMatch(/^whsec_/)
    expect(created.body['data']).toMatchObject({
      id: '1',
      url: HOOK_URL,
      description: 'Billing',
      events: ['invoice.paid'],
      enabled: true,
      disabledReason: null,
      consecutiveFailures: 0,
    })
    const shown = await fx.json('GET', `${BASE}/endpoints/1`, { actor: admin })
    expect(shown.status).toBe(200)
    expect(JSON.stringify(shown.body)).not.toContain(secret)
    expect(JSON.stringify(shown.body)).not.toContain('secret"')
    const list = await fx.json('GET', `${BASE}/endpoints`, { actor: admin })
    expect(JSON.stringify(list.body)).not.toContain(secret.slice(6))
  })

  it('lists newest first with the framework list shape and cursor paging', async () => {
    const fx = await webhooksApp()
    for (let i = 0; i < 3; i++) await create(fx, { url: `https://h${i}.example.com/in` })
    const first = await fx.json('GET', `${BASE}/endpoints?limit=2`, { actor: viewer })
    expect(first.status).toBe(200)
    expect((first.body['data'] as { id: string }[]).map((e) => e.id)).toEqual(['3', '2'])
    expect(first.body['meta']).toEqual({ page: { size: 2, hasMore: true, nextCursor: '2' } })
    const second = await fx.json('GET', `${BASE}/endpoints?limit=2&cursor=2`, { actor: viewer })
    expect((second.body['data'] as { id: string }[]).map((e) => e.id)).toEqual(['1'])
    expect(second.body['meta']).toEqual({ page: { size: 2, hasMore: false } })
  })

  it('serves the catalogue without field lists', async () => {
    const fx = await webhooksApp()
    const events = await fx.json('GET', `${BASE}/events`, { actor: viewer })
    expect(events.body['data']).toEqual([
      { name: 'invoice.paid', description: 'An invoice was paid' },
      { name: 'invoice.refunded', description: 'An invoice was refunded' },
      { name: 'post.created', description: 'A post was created' },
      { name: 'audit.logged', description: 'Not bridged from the bus' },
    ])
  })

  it('updates, disables, re-enables and deletes', async () => {
    const fx = await webhooksApp()
    await create(fx)
    const patched = await fx.json('PATCH', `${BASE}/endpoints/1`, {
      actor: admin,
      body: { events: ['invoice.paid', 'invoice.refunded'], description: 'New', enabled: false },
    })
    expect(patched.status).toBe(200)
    expect(patched.body['data']).toMatchObject({
      events: ['invoice.paid', 'invoice.refunded'],
      description: 'New',
      enabled: false,
      disabledReason: 'manual',
    })
    const enabled = await fx.json('PATCH', `${BASE}/endpoints/1`, {
      actor: admin,
      body: { enabled: true },
    })
    expect(enabled.body['data']).toMatchObject({ enabled: true })
    const deleted = await fx.call('DELETE', `${BASE}/endpoints/1`, { actor: admin })
    expect(deleted.status).toBe(204)
    expect((await fx.json('GET', `${BASE}/endpoints/1`, { actor: admin })).status).toBe(404)
    expect((await fx.call('DELETE', `${BASE}/endpoints/1`, { actor: admin })).status).toBe(404)
  })

  it('rotates the secret and shows the new one once', async () => {
    const fx = await webhooksApp()
    const created = await create(fx)
    const rotated = await fx.json('POST', `${BASE}/endpoints/1/rotate`, { actor: admin })
    expect(rotated.status).toBe(200)
    expect(rotated.body['secret']).not.toBe(created.body['secret'])
    expect(
      (rotated.body['data'] as { previousSecretUntil: string | null }).previousSecretUntil,
    ).not.toBeNull()
  })

  it('pings an endpoint, and lists and shows the delivery with its attempts and payload', async () => {
    const fx = await webhooksApp()
    const created = await create(fx)
    const ping = await fx.json('POST', `${BASE}/endpoints/1/ping`, { actor: admin })
    expect(ping.status).toBe(202)
    const request = fx.http.recorded()[0]
    expect(request?.json()).toMatchObject({ type: 'webhook.ping', data: { endpointId: '1' } })
    expect(
      verifySignature(
        [String(created.body['secret'])],
        request?.headers.get('webhook-signature') ?? '',
        request?.headers.get('webhook-id') ?? '',
        Number(request?.headers.get('webhook-timestamp')),
        request?.body ?? '',
      ),
    ).toBe(true)
    const list = await fx.json(
      'GET',
      `${BASE}/deliveries?endpoint=1&status=succeeded&event=webhook.ping`,
      { actor: viewer },
    )
    expect(list.body['data']).toEqual([
      expect.objectContaining({
        id: '1',
        endpointId: '1',
        event: 'webhook.ping',
        status: 'succeeded',
        attempts: 1,
        lastStatus: 204,
      }),
    ])
    const detail = await fx.json('GET', `${BASE}/deliveries/1`, { actor: viewer })
    expect(detail.body['data']).toMatchObject({
      payload: { type: 'webhook.ping', data: { endpointId: '1' } },
      attemptLog: [
        expect.objectContaining({ attempt: 1, statusCode: 204, outcome: 'succeeded', error: null }),
      ],
    })
    expect(
      (await fx.json('GET', `${BASE}/deliveries?status=failed`, { actor: viewer })).body['data'],
    ).toEqual([])
  })

  it('retries a failed delivery, and refuses one that has not failed', async () => {
    const fx = await webhooksApp({
      settings: { events: { 'invoice.paid': {} }, delivery: { maxAttempts: 1 } },
    })
    await create(fx)
    fx.http.fake({ '*': { status: 500 } })
    await fx.json('POST', `${BASE}/endpoints/1/ping`, { actor: admin })
    fx.http.fake({ '*': { status: 200 } })
    const retried = await fx.json('POST', `${BASE}/deliveries/1/retry`, { actor: admin })
    expect(retried.status).toBe(202)
    expect(retried.body['data']).toMatchObject({ status: 'succeeded', attempts: 2 })
    const again = await fx.json('POST', `${BASE}/deliveries/1/retry`, { actor: admin })
    expect(again.status).toBe(409)
    expect(again.body['code']).toBe('webhooks_conflict')
    expect((await fx.json('POST', `${BASE}/deliveries/99/retry`, { actor: admin })).status).toBe(
      404,
    )
  })

  it('refuses a ping to a disabled endpoint', async () => {
    const fx = await webhooksApp()
    await create(fx)
    await fx.json('PATCH', `${BASE}/endpoints/1`, { actor: admin, body: { enabled: false } })
    const ping = await fx.json('POST', `${BASE}/endpoints/1/ping`, { actor: admin })
    expect(ping.status).toBe(409)
    expect(fx.http.recorded()).toHaveLength(0)
  })

  it('caps the endpoints per team', async () => {
    const fx = await webhooksApp({
      settings: { events: { 'invoice.paid': {} }, endpoints: { maxPerTenant: 2 } },
    })
    expect((await create(fx)).status).toBe(201)
    expect((await create(fx)).status).toBe(201)
    const third = await create(fx)
    expect(third.status).toBe(409)
    expect(third.body['code']).toBe('webhooks_limit_reached')
  })
})

describe('admin API attacks', () => {
  it('requires a signed-in user', async () => {
    const fx = await webhooksApp()
    for (const [method, path] of [
      ['GET', '/events'],
      ['GET', '/endpoints'],
      ['POST', '/endpoints'],
      ['GET', '/endpoints/1'],
      ['PATCH', '/endpoints/1'],
      ['DELETE', '/endpoints/1'],
      ['POST', '/endpoints/1/rotate'],
      ['POST', '/endpoints/1/ping'],
      ['GET', '/deliveries'],
      ['GET', '/deliveries/1'],
      ['POST', '/deliveries/1/retry'],
    ] as const) {
      const response = await fx.json(
        method,
        `${BASE}${path}`,
        method === 'GET' || method === 'DELETE' ? {} : { body: {} },
      )
      expect(response.status, `${method} ${path}`).toBe(401)
      expect(response.body['code']).toBe('webhooks_unauthenticated')
    }
  })

  it('denies by default, before any lookup (no 404 vs 403 oracle)', async () => {
    const fx = await webhooksApp()
    await create(fx)
    for (const path of ['/endpoints/1', '/endpoints/999', '/endpoints', '/deliveries', '/events'])
      expect((await fx.json('GET', `${BASE}${path}`, { actor: member })).status, path).toBe(403)
    // A viewer may look but not change.
    expect(
      (await fx.json('PATCH', `${BASE}/endpoints/1`, { actor: viewer, body: { enabled: false } }))
        .status,
    ).toBe(403)
    expect((await fx.call('DELETE', `${BASE}/endpoints/1`, { actor: viewer })).status).toBe(403)
    expect((await fx.json('POST', `${BASE}/endpoints/1/rotate`, { actor: viewer })).status).toBe(
      403,
    )
    expect((await fx.json('POST', `${BASE}/endpoints/1/ping`, { actor: viewer })).status).toBe(403)
    expect((await create(fx, {})).status).toBe(201)
    const forbidden = await fx.json('POST', `${BASE}/endpoints`, {
      actor: viewer,
      body: { url: HOOK_URL, events: ['invoice.paid'] },
    })
    expect(forbidden.status).toBe(403)
    // The policy sees the draft: this one refuses URLs containing "denied".
    expect((await create(fx, { url: 'https://denied.example.com/in' })).status).toBe(403)
  })

  it('denies when the policy throws', async () => {
    const fx = await webhooksApp()
    const broken = await fx.json('GET', `${BASE}/endpoints`, { actor: actor('9', ['boom']) })
    expect(broken.status).toBe(403)
  })

  it('refuses SSRF-shaped URLs at creation, listing every issue without echoing input', async () => {
    const fx = await webhooksApp()
    const response = await create(fx, {
      url: 'http://admin:hunter2@169.254.169.254/latest#x', // trufflehog:ignore
      events: ['nope.event', 'invoice.paid', 'invoice.paid'],
      admin: true,
    })
    expect(response.status).toBe(422)
    expect(response.body['code']).toBe('webhooks_validation_failed')
    const issues = (response.body['issues'] as { code: string }[]).map((i) => i.code)
    expect(issues).toEqual(
      expect.arrayContaining([
        'unknown_key',
        'insecure_url',
        'url_credentials',
        'url_fragment',
        'ip_literal',
        'unknown_event',
        'duplicate',
      ]),
    )
    expect(JSON.stringify(response.body)).not.toContain('hunter2')
    expect(JSON.stringify(response.body)).not.toContain('169.254')
  })

  it('refuses unknown, repeated and malformed query parameters', async () => {
    const fx = await webhooksApp()
    for (const query of [
      'staus=failed',
      'status=failed&status=pending',
      'status=exploded',
      'limit=0',
      'limit=101',
      'limit=abc',
      'cursor=-1',
      "cursor=1' OR '1'='1",
      'endpoint=0x1',
      'event=Not%20An%20Event',
    ]) {
      const response = await fx.json('GET', `${BASE}/deliveries?${query}`, { actor: viewer })
      expect(response.status, query).toBe(400)
      expect(response.body['code']).toBe('webhooks_invalid_query')
    }
    expect((await fx.json('GET', `${BASE}/endpoints/1?x=1`, { actor: viewer })).status).toBe(400)
    expect(
      (await fx.json('GET', `${BASE}/endpoints?status=failed`, { actor: viewer })).status,
    ).toBe(400)
  })

  it('answers 404 for malformed ids without touching SQL', async () => {
    const fx = await webhooksApp()
    for (const id of ['abc', '1.5', '-1', '0', '99999999999999999999', '1%20OR%201=1'])
      expect((await fx.json('GET', `${BASE}/endpoints/${id}`, { actor: viewer })).status, id).toBe(
        404,
      )
    expect((await fx.json('GET', `${BASE}/deliveries/abc`, { actor: viewer })).status).toBe(404)
  })

  it('refuses bodies that are not JSON objects', async () => {
    const fx = await webhooksApp()
    const array = await fx.json('POST', `${BASE}/endpoints`, { actor: admin, raw: '[1,2]' })
    expect(array.status).toBe(422)
    const empty = await fx.json('PATCH', `${BASE}/endpoints/1`, { actor: admin, body: {} })
    expect(empty.status).toBe(404)
    await create(fx)
    const nothing = await fx.json('PATCH', `${BASE}/endpoints/1`, { actor: admin, body: {} })
    expect(nothing.status).toBe(422)
    const malformed = await fx.call('POST', `${BASE}/endpoints`, { actor: admin, raw: '{"url":' })
    expect(malformed.status).toBeGreaterThanOrEqual(400)
    expect(malformed.status).toBeLessThan(500)
  })

  it('answers 503 (logged by name) when the tables are not migrated', async () => {
    const fx = await webhooksApp({ skipMigrations: true })
    const response = await fx.json('GET', `${BASE}/endpoints`, { actor: admin })
    expect(response.status).toBe(503)
    expect(response.body['code']).toBe('webhooks_unavailable')
  })
})
