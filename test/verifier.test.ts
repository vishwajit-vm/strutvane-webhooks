/**
 * Incoming verification: the verifier alone (headers, tolerance, body limits, signatures under
 * rotation, replay, JSON safety, fuzzing) and `verifiedWebhook()` through a real app route with
 * the database replay store on SQLite and PGlite.
 */
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { DatabaseReceiptStore, MemoryReceiptStore } from '../src/incoming/receipts.ts'
import { verifiedWebhook } from '../src/incoming/route.ts'
import { createWebhookVerifier, parseJson, readCapped } from '../src/incoming/verifier.ts'
import { generateSecret, sign } from '../src/signature.ts'
import { type EngineName, MINUTE, webhooksApp } from './helpers/app.ts'

const NOW = Date.UTC(2026, 11, 28, 10)
const SECONDS = Math.floor(NOW / 1000)

function signed(
  secret: string,
  body: string,
  options: { id?: string; ts?: number; headers?: Record<string, string> } = {},
): Request {
  const id = options.id ?? 'msg_1'
  const ts = options.ts ?? SECONDS
  return new Request('http://localhost/in', {
    method: 'POST',
    body,
    headers: {
      'content-type': 'application/json',
      'webhook-id': id,
      'webhook-timestamp': String(ts),
      'webhook-signature': sign(secret, id, ts, body),
      ...options.headers,
    },
  })
}

describe('verifier', () => {
  const secret = generateSecret()
  const make = (extra: Partial<Parameters<typeof createWebhookVerifier>[0]> = {}) =>
    createWebhookVerifier({
      secrets: [secret],
      now: () => NOW,
      receipts: new MemoryReceiptStore(),
      ...extra,
    })

  it('accepts a signed request and returns the exact body and parsed payload', async () => {
    const body = '{"type":"invoice.paid","data":{"id":1}}'
    const webhook = await make().verify(signed(secret, body))
    expect(webhook).toEqual({
      id: 'msg_1',
      timestamp: SECONDS,
      raw: body,
      payload: { type: 'invoice.paid', data: { id: 1 } },
    })
  })

  it('refuses missing and malformed headers with the same answer', async () => {
    const verifier = make()
    const body = '{}'
    for (const headers of [
      { 'webhook-id': '' },
      { 'webhook-id': 'has space' },
      { 'webhook-id': 'x'.repeat(129) },
      { 'webhook-timestamp': '' },
      { 'webhook-timestamp': '-5' },
      { 'webhook-timestamp': '1e9' },
      { 'webhook-timestamp': '1234567890123' },
      { 'webhook-signature': '' },
      { 'webhook-signature': 'v1,garbage' },
    ])
      await expect(
        verifier.verify(signed(secret, body, { headers })),
        JSON.stringify(headers),
      ).rejects.toMatchObject({
        code: 'webhooks_signature_invalid',
        status: 401,
      })
  })

  it('refuses timestamps outside the tolerance, either side', async () => {
    const verifier = make({ toleranceSeconds: 60 })
    await expect(
      verifier.verify(signed(secret, '{}', { ts: SECONDS - 61, id: 'a' })),
    ).rejects.toMatchObject({ code: 'webhooks_signature_invalid' })
    await expect(
      verifier.verify(signed(secret, '{}', { ts: SECONDS + 61, id: 'b' })),
    ).rejects.toMatchObject({ code: 'webhooks_signature_invalid' })
    await expect(
      verifier.verify(signed(secret, '{}', { ts: SECONDS - 59, id: 'c' })),
    ).resolves.toBeDefined()
  })

  it('refuses a body signed with another secret, or changed by one byte', async () => {
    const verifier = make()
    await expect(verifier.verify(signed(generateSecret(), '{}'))).rejects.toMatchObject({
      code: 'webhooks_signature_invalid',
    })
    const request = signed(secret, '{"a":1}')
    const tampered = new Request(request.url, {
      method: 'POST',
      headers: request.headers,
      body: '{"a":2}',
    })
    await expect(verifier.verify(tampered)).rejects.toMatchObject({
      code: 'webhooks_signature_invalid',
    })
  })

  it('accepts either secret while the sender rotates', async () => {
    const next = generateSecret()
    const verifier = make({ secrets: [secret, next] })
    await expect(verifier.verify(signed(next, '{}', { id: 'a' }))).resolves.toBeDefined()
    await expect(verifier.verify(signed(secret, '{}', { id: 'b' }))).resolves.toBeDefined()
  })

  it('refuses a replayed id, and accepts it again once forgotten', async () => {
    const verifier = make()
    await verifier.verify(signed(secret, '{}'))
    await expect(verifier.verify(signed(secret, '{}'))).rejects.toMatchObject({
      code: 'webhooks_replayed',
      status: 409,
    })
    await verifier.forget('msg_1')
    await expect(verifier.verify(signed(secret, '{}'))).resolves.toBeDefined()
  })

  it('does not remember ids of requests that fail the signature (no id squatting)', async () => {
    const verifier = make()
    await expect(verifier.verify(signed(generateSecret(), '{}'))).rejects.toBeDefined()
    await expect(verifier.verify(signed(secret, '{}'))).resolves.toBeDefined()
  })

  it('forgets the id when the JSON is refused, so a fixed retry is accepted', async () => {
    const verifier = make()
    await expect(verifier.verify(signed(secret, '{"__proto__":{"x":1}}'))).rejects.toMatchObject({
      code: 'webhooks_invalid_payload',
      status: 400,
    })
    await expect(verifier.verify(signed(secret, '{}'))).resolves.toBeDefined()
  })

  it('works without a replay store (documented: replays inside the tolerance pass)', async () => {
    const verifier = createWebhookVerifier({ secrets: [secret], now: () => NOW })
    await verifier.verify(signed(secret, '{}'))
    await expect(verifier.verify(signed(secret, '{}'))).resolves.toBeDefined()
    await verifier.forget('msg_1')
  })

  it('refuses oversized bodies by content-length and while streaming', async () => {
    const verifier = make({ maxBytes: 1024 })
    const big = JSON.stringify({ s: 'x'.repeat(2000) })
    await expect(verifier.verify(signed(secret, big))).rejects.toMatchObject({
      code: 'webhooks_payload_too_large',
      status: 413,
    })
    // A streamed body with no content-length is counted while reading and cut off.
    let pulled = 0
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1
        if (pulled > 1000) controller.close()
        else controller.enqueue(new Uint8Array(512))
      },
    })
    const request = new Request('http://localhost/in', {
      method: 'POST',
      body: stream,
      duplex: 'half',
    } as RequestInit)
    await expect(readCapped(request, 1024)).rejects.toMatchObject({
      code: 'webhooks_payload_too_large',
    })
    expect(pulled).toBeLessThan(10)
    const lying = new Request('http://localhost/in', {
      method: 'POST',
      body: '{}',
      headers: { 'content-length': 'abc' },
    })
    await expect(readCapped(lying, 1024)).rejects.toMatchObject({
      code: 'webhooks_payload_too_large',
    })
    expect((await readCapped(new Request('http://localhost/in'), 10)).length).toBe(0)
  })

  it('refuses unsafe JSON', () => {
    let deep = '1'
    for (let i = 0; i < 40; i++) deep = `[${deep}]`
    for (const bad of [
      '{',
      '{"constructor":{}}',
      '{"a":{"prototype":1}}',
      deep,
      '[{"__proto__":null}]',
    ])
      expect(() => parseJson(bad), bad).toThrow(
        expect.objectContaining({ code: 'webhooks_invalid_payload' }),
      )
    expect(parseJson('[1,{"a":"b"},null]')).toEqual([1, { a: 'b' }, null])
  })

  it('refuses bad settings', () => {
    expect(() => createWebhookVerifier({ secrets: [] })).toThrow(
      expect.objectContaining({ code: 'webhooks_invalid_config' }),
    )
    expect(() => createWebhookVerifier({ secrets: ['nope'] })).toThrow(
      expect.objectContaining({ code: 'webhooks_invalid_config' }),
    )
    expect(() => createWebhookVerifier({ secrets: [secret], toleranceSeconds: 0 })).toThrow(
      expect.objectContaining({ code: 'webhooks_invalid_config' }),
    )
    expect(() => createWebhookVerifier({ secrets: [secret], maxBytes: 1.5 })).toThrow(
      expect.objectContaining({ code: 'webhooks_invalid_config' }),
    )
  })

  it('never accepts a random signature header (fuzzed)', async () => {
    const verifier = make()
    await fc.assert(
      fc.property(
        fc.string({ maxLength: 200 }),
        fc.string({ maxLength: 100 }),
        async (header, body) => {
          const request = new Request('http://localhost/in', {
            method: 'POST',
            body,
            headers: {
              'webhook-id': 'msg_f',
              'webhook-timestamp': String(SECONDS),
              'webhook-signature': header.replace(/[^\x20-\x7e]/g, ''),
            },
          })
          await expect(verifier.verify(request)).rejects.toMatchObject({
            code: 'webhooks_signature_invalid',
          })
        },
      ),
      { numRuns: 150 },
    )
  })
})

describe('memory receipt store', () => {
  it('expires, prunes and evicts when full', async () => {
    const store = new MemoryReceiptStore(2)
    expect(await store.remember('s', 'a', 100, 0)).toBe(true)
    expect(await store.remember('s', 'a', 100, 50)).toBe(false)
    expect(await store.remember('s', 'a', 200, 100)).toBe(true)
    expect(await store.remember('t', 'a', 100, 0)).toBe(true)
    expect(await store.remember('s', 'b', 300, 0)).toBe(true)
    expect(await store.remember('s', 'c', 300, 0)).toBe(true)
    expect(await store.prune(1000)).toBe(2)
  })
})

describe.each<EngineName>(['sqlite', 'pglite'])('verifiedWebhook on %s', (engine) => {
  const secret = generateSecret()
  const settings = {
    events: { 'invoice.paid': {} },
    incoming: { billing: { secrets: [secret], toleranceSeconds: 300, maxBytes: 4096 } },
  }

  async function app(handler: Parameters<typeof verifiedWebhook>[1] = () => undefined) {
    const received: unknown[] = []
    const fx = await webhooksApp({
      engine,
      settings,
      routes: (router) => {
        router.post(
          '/hooks/billing',
          verifiedWebhook('billing', async (webhook, ctx) => {
            received.push(webhook.payload)
            return handler(webhook, ctx)
          }),
        )
        router.post(
          '/hooks/unknown',
          verifiedWebhook('unknown', () => undefined),
        )
      },
    })
    const send = (body: string, id = 'msg_r1', ts = Math.floor(fx.clock.now() / 1000)) =>
      fx.json('POST', '/api/hooks/billing', {
        raw: body,
        headers: {
          'webhook-id': id,
          'webhook-timestamp': String(ts),
          'webhook-signature': sign(secret, id, ts, body),
        },
      })
    return { fx, received, send }
  }

  it('calls the handler once per message id; a replay answers 200 duplicate', async () => {
    const { fx, received, send } = await app()
    expect(await send('{"n":1}')).toMatchObject({ status: 200, body: { received: true } })
    expect(await send('{"n":1}')).toMatchObject({
      status: 200,
      body: { received: true, duplicate: true },
    })
    expect(received).toEqual([{ n: 1 }])
    expect(await fx.rows('webhook_receipts')).toHaveLength(1)
  })

  it('accepts the id again after it expires', async () => {
    const { fx, received, send } = await app()
    await send('{}', 'msg_e')
    fx.clock.advance(11 * MINUTE)
    expect((await send('{}', 'msg_e')).body).toEqual({ received: true })
    expect(received).toHaveLength(2)
    const store = new DatabaseReceiptStore()
    fx.clock.advance(11 * MINUTE)
    expect(await fx.inApp(() => store.prune(fx.clock.now()))).toBe(1)
  })

  it('answers 401 for a bad signature and 413 for an oversized body, without calling the handler', async () => {
    const { fx, received } = await app()
    const bad = await fx.json('POST', '/api/hooks/billing', {
      raw: '{}',
      headers: {
        'webhook-id': 'msg_x',
        'webhook-timestamp': String(Math.floor(fx.clock.now() / 1000)),
        'webhook-signature': 'v1,AAAA',
      },
    })
    expect(bad.status).toBe(401)
    expect(bad.body['code']).toBe('webhooks_signature_invalid')
    const big = await fx.json('POST', '/api/hooks/billing', { raw: 'x'.repeat(5000) })
    expect([401, 413]).toContain(big.status)
    expect(received).toEqual([])
  })

  it('forgets the id when the handler throws, so the retry runs it again', async () => {
    let calls = 0
    const { fx, send } = await app(() => {
      calls += 1
      if (calls === 1) throw new Error('downstream failed')
      return new Response(null, { status: 204 })
    })
    expect((await send('{}', 'msg_t')).status).toBe(500)
    expect((await send('{}', 'msg_t')).status).toBe(204)
    expect(calls).toBe(2)
    expect(await fx.rows('webhook_receipts')).toHaveLength(1)
  })

  it('fails closed with a config error for an unknown source', async () => {
    const { fx } = await app()
    const response = await fx.json('POST', '/api/hooks/unknown', { raw: '{}' })
    expect(response.status).toBe(500)
  })
})
