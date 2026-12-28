/**
 * SSRF and response limits with the framework's real HTTP client (no fakes): a resolver injected
 * into the client decides what each host name "resolves" to, and a real HTTP server on 127.0.0.1
 * plays the receiver (reachable only because the suite lists it in `endpoints.allow`).
 *
 * Proves: private, loopback, link-local, metadata, CGNAT and IPv6-internal answers are refused at
 * send time and disable the endpoint; the guard runs again on every attempt (DNS rebinding);
 * redirects are never followed; oversized and slow responses are cut off.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { HttpClient, HttpClientToken } from '@strutvane/framework'
import { describe, expect, it } from 'vitest'
import { WebhookHttpClientToken } from '../src/tokens.ts'
import { endpoint, HOUR, onCleanup, type WebhooksApp, webhooksApp } from './helpers/app.ts'

type Handler = (request: IncomingMessage, response: ServerResponse) => void

async function receiver(
  handler: Handler,
): Promise<{ readonly port: number; readonly hits: string[] }> {
  const hits: string[] = []
  const server: Server = createServer((request, response) => {
    hits.push(request.url ?? '')
    handler(request, response)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  onCleanup(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  )
  return { port: (server.address() as AddressInfo).port, hits }
}

async function guardedApp(
  resolve: (host: string) => readonly string[],
  settings: Record<string, unknown> = {},
): Promise<WebhooksApp> {
  return webhooksApp({
    realHttp: true,
    settings: {
      events: { 'invoice.paid': {} },
      endpoints: { allowHttp: true, allow: ['127.0.0.1'] },
      ...settings,
    },
    before: (app) => {
      app.container.value(
        WebhookHttpClientToken,
        new HttpClient({ resolver: async (host) => resolve(host) }),
      )
    },
  })
}

describe('SSRF guard at send time', () => {
  it('refuses every internal answer, sends nothing and disables the endpoint', async () => {
    const internal = [
      '10.0.0.5',
      '172.16.3.4',
      '192.168.1.1',
      '127.0.0.1',
      '127.9.9.9',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '::1',
      'fd00::1',
      'fe80::1',
      '::ffff:10.0.0.1',
    ]
    for (const address of internal) {
      // 127.0.0.1 is allowed for the suite's receiver; this app allows nothing.
      const fx = await webhooksApp({
        realHttp: true,
        settings: { events: { 'invoice.paid': {} } },
        before: (app) => {
          app.container.value(
            WebhookHttpClientToken,
            new HttpClient({ resolver: async () => [address] }),
          )
        },
      })
      await endpoint(fx, { url: 'https://evil.example.com/in' })
      await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
      const [row] = await fx.rows('webhook_endpoints')
      expect(row?.['disabled_reason'], address).toBe('address_blocked')
      const [attempt] = await fx.rows('webhook_attempts')
      expect(attempt, address).toMatchObject({ error: 'ssrf_blocked', status_code: null })
      expect((await fx.rows('webhook_deliveries'))[0]?.['status']).toBe('failed')
    }
  })

  it('refuses a name with one public and one internal answer', async () => {
    const fx = await guardedApp(() => ['93.184.215.14', '10.0.0.1'])
    await endpoint(fx, { url: 'https://mixed.example.com/in' })
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
    expect((await fx.rows('webhook_attempts'))[0]?.['error']).toBe('ssrf_blocked')
  })

  it('checks again on every attempt (DNS rebinding after a good first answer)', async () => {
    const server = await receiver((_request, response) => {
      response.writeHead(500).end()
    })
    let calls = 0
    const fx = await guardedApp(() => {
      calls += 1
      return calls === 1 ? ['127.0.0.1'] : ['127.0.0.2']
    })
    await endpoint(fx, { url: `http://rebind.example.com:${server.port}/in` })
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
    expect(server.hits).toHaveLength(1)
    expect((await fx.rows('webhook_deliveries'))[0]?.['status']).toBe('pending')
    fx.clock.advance(HOUR)
    await fx.inApp(() => fx.service().sweep())
    expect(server.hits).toHaveLength(1)
    const attempts = await fx.rows('webhook_attempts')
    expect(attempts.map((a) => a['error'])).toEqual(['http_status', 'ssrf_blocked'])
    expect((await fx.rows('webhook_endpoints'))[0]?.['disabled_reason']).toBe('address_blocked')
  })

  it('never follows a redirect, even to an allowed address', async () => {
    const server = await receiver((request, response) => {
      if (request.url === '/in') response.writeHead(302, { location: '/elsewhere' }).end()
      else response.writeHead(200).end()
    })
    const fx = await guardedApp(() => ['127.0.0.1'])
    await endpoint(fx, { url: `http://hooks.receiver.example:${server.port}/in` })
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
    expect(server.hits).toEqual(['/in'])
    expect((await fx.rows('webhook_attempts'))[0]?.['error']).toBe('too_many_redirects')
    expect((await fx.rows('webhook_deliveries'))[0]?.['status']).toBe('pending')
  })

  it('delivers to the allowed receiver with the signed headers', async () => {
    const seen: Record<string, string | string[] | undefined>[] = []
    const server = await receiver((request, response) => {
      seen.push(request.headers)
      request.resume()
      request.on('end', () => response.writeHead(204).end())
    })
    const fx = await guardedApp(() => ['127.0.0.1'])
    await endpoint(fx, { url: `http://hooks.receiver.example:${server.port}/in` })
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
    expect((await fx.rows('webhook_deliveries'))[0]?.['status']).toBe('succeeded')
    expect(seen[0]?.['webhook-signature']).toMatch(/^v1,/)
    expect(seen[0]?.['webhook-id']).toMatch(/^msg_/)
  })
})

describe("the app's own HTTP client", () => {
  it('never lends its allow list to webhook deliveries', async () => {
    const server = await receiver((_request, response) => {
      response.writeHead(200).end()
    })
    // The app's client may reach 127.0.0.1 for its own integrations; deliveries use the
    // package's client, so a team's endpoint on that address is still blocked.
    const fx = await webhooksApp({
      realHttp: true,
      settings: {
        events: { 'invoice.paid': {} },
        endpoints: { allowHttp: true, allowIpLiterals: true },
      },
      before: (app) => {
        app.container.value(HttpClientToken, new HttpClient({ allow: ['127.0.0.1'] }))
      },
    })
    await endpoint(fx, { url: `http://127.0.0.1:${server.port}/in` })
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
    expect(server.hits).toEqual([])
    expect((await fx.rows('webhook_attempts'))[0]?.['error']).toBe('ssrf_blocked')
  })
})

describe('response limits', () => {
  it('cuts off an oversized response and retries', async () => {
    const server = await receiver((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/plain' }).end('x'.repeat(200_000))
    })
    const fx = await guardedApp(() => ['127.0.0.1'], { delivery: { maxResponseBytes: 1024 } })
    await endpoint(fx, { url: `http://hooks.receiver.example:${server.port}/in` })
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
    expect((await fx.rows('webhook_attempts'))[0]?.['error']).toBe('response_too_large')
    expect((await fx.rows('webhook_deliveries'))[0]?.['status']).toBe('pending')
  })

  it('times out a receiver that never answers', async () => {
    const server = await receiver(() => {
      // Never answers.
    })
    const fx = await guardedApp(() => ['127.0.0.1'], { delivery: { timeoutMs: 1000 } })
    await endpoint(fx, { url: `http://hooks.receiver.example:${server.port}/in` })
    const started = Date.now()
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
    expect(Date.now() - started).toBeLessThan(10_000)
    expect((await fx.rows('webhook_attempts'))[0]?.['error']).toBe('timeout')
  })
})
