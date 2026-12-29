/**
 * Endpoint secrets (RFC-0035 §5.3) through the real HTTP kernel:
 *
 * - sealed under `webhooks.endpoint-secret:<endpoint uuid>`, so a sealed value moved to another
 *   endpoint's row doesn't open there (the delivery fails closed with `secret_unreadable`);
 * - `POST …/rotate { "keepPrevious": false }` revokes the old secret at once; the body is optional
 *   and strict (unknown members and wrong types are 422, other media types 415);
 * - audit lines for create, rotate, URL and events changes, disable/enable and delete: the actor's
 *   id and the endpoint's uuid, never the URL or a secret.
 */
import { EncrypterToken } from '@strutvane/framework'
import type { LogFields } from '@strutvane/framework/contracts'
import { runWithoutTenant, sql, unsafeRaw } from '@strutvane/framework/database'
import { describe, expect, it } from 'vitest'
import { SecretBox, secretPurpose } from '../src/secrets.ts'
import { verifySignature } from '../src/signature.ts'
import {
  ADMIN,
  actor,
  endpoint,
  HOOK_URL,
  publicIdOf,
  TENANT_A,
  type WebhooksApp,
  webhooksApp,
} from './helpers/app.ts'

const BASE = '/api/_webhooks'
const admin = actor('1', ADMIN)

function signedWith(fx: WebhooksApp, secret: string): boolean {
  const request = fx.http.recorded().at(-1)
  if (request === undefined) return false
  return verifySignature(
    [secret],
    request.headers.get('webhook-signature') ?? '',
    request.headers.get('webhook-id') ?? '',
    Number(request.headers.get('webhook-timestamp')),
    request.body ?? '',
  )
}

describe('secret purpose', () => {
  it('binds a sealed secret to its endpoint’s uuid', async () => {
    const fx = await webhooksApp()
    await endpoint(fx)
    const second = await endpoint(fx, { url: 'https://other.example.com/in' })
    const [first, other] = await fx.rows('webhook_endpoints')
    const box = new SecretBox(() => fx.app.make(EncrypterToken))
    expect(box.open(first?.['secret'], String(first?.['uuid']))).toMatch(/^whsec_/)
    // The same value under the other endpoint's uuid: unreadable.
    expect(box.open(first?.['secret'], String(other?.['uuid']))).toBeUndefined()
    expect(box.open(first?.['secret'], 'not-a-uuid')).toBeUndefined()
    expect(() => secretPurpose('not-a-uuid')).toThrow(TypeError)
    expect(secretPurpose('0193B2A4-C0DE-7000-8000-00000000000A')).toBe(
      'webhooks.endpoint-secret:0193b2a4-c0de-7000-8000-00000000000a',
    )
    // Moved into the second endpoint's row, the first's sealed secret signs nothing.
    await fx.inApp(() =>
      runWithoutTenant('test', () =>
        fx.connection.run(
          unsafeRaw(
            'test',
            sql`UPDATE webhook_endpoints SET secret = ${String(first?.['secret'])} WHERE uuid = ${second.id}`,
          ),
        ),
      ),
    )
    fx.http.fake({ '*': { status: 200 } })
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
    expect(fx.http.recorded()).toHaveLength(1)
    const attempts = await fx.rows('webhook_attempts')
    expect(attempts.map((row) => row['error'])).toEqual(
      expect.arrayContaining(['secret_unreadable']),
    )
  })

  it('gives every endpoint a UUIDv7 public id from the framework generator', async () => {
    const fx = await webhooksApp()
    await endpoint(fx)
    const [row] = await fx.rows('webhook_endpoints')
    expect(String(row?.['uuid'])).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    )
  })
})

describe('rotate over HTTP', () => {
  it('keeps the old secret through the overlap by default, and revokes it with keepPrevious false', async () => {
    const fx = await webhooksApp()
    const created = await fx.json('POST', `${BASE}/endpoints`, {
      actor: admin,
      body: { url: HOOK_URL, events: ['invoice.paid'] },
    })
    const first = String(created.body['secret'])
    // No body at all: the overlap is kept.
    const kept = await fx.json(
      'POST',
      `${BASE}/endpoints/${await publicIdOf(fx, 'webhook_endpoints', 1)}/rotate`,
      { actor: admin },
    )
    expect(kept.status).toBe(200)
    expect((kept.body['data'] as Record<string, unknown>)['previousSecretUntil']).not.toBeNull()
    const second = String(kept.body['secret'])
    fx.http.fake({ '*': { status: 200 } })
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
    expect(signedWith(fx, first)).toBe(true)
    // A leaked secret: revoked at once, the previous one is gone too.
    const revoked = await fx.json(
      'POST',
      `${BASE}/endpoints/${await publicIdOf(fx, 'webhook_endpoints', 1)}/rotate`,
      {
        actor: admin,
        body: { keepPrevious: false },
      },
    )
    expect(revoked.status).toBe(200)
    expect(revoked.headers.get('cache-control')).toBe('no-store')
    expect((revoked.body['data'] as Record<string, unknown>)['previousSecretUntil']).toBeNull()
    const third = String(revoked.body['secret'])
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 2 }))
    expect(fx.http.recorded().at(-1)?.headers.get('webhook-signature')?.split(' ')).toHaveLength(1)
    expect(signedWith(fx, third)).toBe(true)
    expect(signedWith(fx, second)).toBe(false)
    // An explicit true is the default.
    const explicit = await fx.json(
      'POST',
      `${BASE}/endpoints/${await publicIdOf(fx, 'webhook_endpoints', 1)}/rotate`,
      {
        actor: admin,
        body: { keepPrevious: true },
      },
    )
    expect((explicit.body['data'] as Record<string, unknown>)['previousSecretUntil']).not.toBeNull()
  })

  it('validates the body strictly', async () => {
    const fx = await webhooksApp()
    await fx.json('POST', `${BASE}/endpoints`, {
      actor: admin,
      body: { url: HOOK_URL, events: ['invoice.paid'] },
    })
    const unknown = await fx.json(
      'POST',
      `${BASE}/endpoints/${await publicIdOf(fx, 'webhook_endpoints', 1)}/rotate`,
      {
        actor: admin,
        body: { keepPrevious: false, secret: 'whsec_mine' },
      },
    )
    expect(unknown.status).toBe(422)
    expect(unknown.body['issues']).toEqual([
      expect.objectContaining({ path: ['secret'], code: 'unknown_key' }),
    ])
    const wrongType = await fx.json(
      'POST',
      `${BASE}/endpoints/${await publicIdOf(fx, 'webhook_endpoints', 1)}/rotate`,
      {
        actor: admin,
        body: { keepPrevious: 'no' },
      },
    )
    expect(wrongType.status).toBe(422)
    expect(wrongType.body['issues']).toEqual([
      expect.objectContaining({ path: ['keepPrevious'], code: 'invalid_type' }),
    ])
    expect(
      (
        await fx.json(
          'POST',
          `${BASE}/endpoints/${await publicIdOf(fx, 'webhook_endpoints', 1)}/rotate`,
          { actor: admin, body: [] },
        )
      ).status,
    ).toBe(422)
    const text = await fx.call(
      'POST',
      `${BASE}/endpoints/${await publicIdOf(fx, 'webhook_endpoints', 1)}/rotate`,
      {
        actor: admin,
        raw: 'keepPrevious=false',
        headers: { 'content-type': 'text/plain' },
      },
    )
    expect(text.status).toBe(415)
    // Nothing was rotated by the refused requests.
    expect((await fx.rows('webhook_endpoints'))[0]?.['previous_secret']).toBeNull()
  })
})

describe('audit log', () => {
  function audits(fx: WebhooksApp): LogFields[] {
    return fx.logger.entries
      .filter((entry) => entry.message === 'webhooks: audit')
      .map((entry) => entry.fields ?? {})
  }

  it('logs each endpoint change with the actor id and the endpoint uuid, never the URL or a secret', async () => {
    const fx = await webhooksApp({ tenancy: true })
    const who = actor('7', ADMIN, TENANT_A)
    const url = 'https://hooks.receiver.example/in?token=abc123'
    const created = await fx.json('POST', `${BASE}/endpoints`, {
      actor: who,
      body: { url, events: ['invoice.paid'] },
    })
    expect(created.status).toBe(201)
    const id = String((created.body['data'] as Record<string, unknown>)['id'])
    const path = `${BASE}/endpoints/${id}`
    const patch = (body: Record<string, unknown>) => fx.json('PATCH', path, { actor: who, body })
    expect((await patch({ url: 'https://hooks.receiver.example/v2?token=def456' })).status).toBe(
      200,
    )
    expect((await patch({ events: ['invoice.paid', 'invoice.refunded'] })).status).toBe(200)
    expect((await patch({ description: 'only text' })).status).toBe(200)
    expect((await patch({ enabled: false })).status).toBe(200)
    // Disabling an endpoint that is already disabled changes nothing and logs nothing.
    expect((await patch({ enabled: false })).status).toBe(200)
    expect((await patch({ enabled: true })).status).toBe(200)
    const rotated = await fx.json('POST', `${path}/rotate`, {
      actor: who,
      body: { keepPrevious: false },
    })
    expect((await fx.call('DELETE', path, { actor: who })).status).toBe(204)
    const [row] = await fx.rows('webhook_endpoints', TENANT_A)
    expect(row).toBeUndefined()
    const lines = audits(fx)
    expect(lines.map((line) => line['action'])).toEqual([
      'endpoint.created',
      'endpoint.url_changed',
      'endpoint.events_changed',
      'endpoint.disabled',
      'endpoint.enabled',
      'endpoint.secret_rotated',
      'endpoint.deleted',
    ])
    const uuid = lines[0]?.['endpoint']
    expect(String(uuid)).toMatch(/^[0-9a-f-]{36}$/)
    for (const line of lines)
      expect(line).toMatchObject({ endpoint: uuid, actor: '7', tenant: TENANT_A })
    expect(lines[5]).toMatchObject({ keptPrevious: false })
    const everything = JSON.stringify(fx.logger.entries)
    for (const secret of [created.body['secret'], rotated.body['secret']])
      expect(everything).not.toContain(String(secret))
    expect(everything).not.toContain('token=')
    expect(everything).not.toContain('hooks.receiver.example')
  })

  it('logs app-code changes with a null actor', async () => {
    const fx = await webhooksApp()
    const { id } = await endpoint(fx)
    await fx.inApp(() => fx.service().rotateSecret(id))
    expect(audits(fx).map((line) => [line['action'], line['actor']])).toEqual([
      ['endpoint.created', null],
      ['endpoint.secret_rotated', null],
    ])
  })
})
