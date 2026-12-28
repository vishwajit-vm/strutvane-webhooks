/**
 * SSRF and response limits with the framework's real HTTP client (no fakes): a resolver injected
 * into the client decides what each host name "resolves" to, and a real HTTP server on 127.0.0.1
 * plays the receiver (reachable only because the suite lists it in `endpoints.allow`).
 *
 * Proves: private, loopback, link-local, metadata, CGNAT and IPv6-internal answers are refused at
 * send time and disable the endpoint; the guard runs again on every attempt (DNS rebinding);
 * redirects are never followed; oversized and slow responses are cut off. With the package's own
 * client (RFC-0035 §6.1 step 3): its c-ares resolver against a local DNS server, the extra cloud
 * host addresses in every IPv6 form, ports at send time, and an attempt bounded by its deadline
 * even when DNS never answers.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { HttpClient, HttpClientToken } from '@strutvane/framework'
import { describe, expect, it } from 'vitest'
import { createDeliveryClient, type DeliveryClientOptions } from '../src/client.ts'
import { WebhookHttpClientToken } from '../src/tokens.ts'
import { endpoint, HOUR, onCleanup, type WebhooksApp, webhooksApp } from './helpers/app.ts'
import { fakeDns } from './helpers/dns.ts'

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
  port = 443,
): Promise<WebhooksApp> {
  return webhooksApp({
    realHttp: true,
    settings: {
      events: { 'invoice.paid': {} },
      endpoints: { allowHttp: true, allow: ['127.0.0.1'], ports: [port] },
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
      '::ffff:7f00:1',
      '64:ff9b::a9fe:a9fe',
      '2002:a00:1::1',
      '::ffff:0:a9fe:a9fe',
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
    const fx = await guardedApp(
      () => {
        calls += 1
        return calls === 1 ? ['127.0.0.1'] : ['127.0.0.2']
      },
      {},
      server.port,
    )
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
    const fx = await guardedApp(() => ['127.0.0.1'], {}, server.port)
    await endpoint(fx, { url: `http://hooks.receiver.example:${server.port}/in` })
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
    expect(server.hits).toEqual(['/in'])
    // RFC-0035 §6.2: with a Location header the client stops before reporting the response, so
    // no status code is kept; the failure is retried.
    expect((await fx.rows('webhook_attempts'))[0]).toMatchObject({
      error: 'too_many_redirects',
      status_code: null,
      outcome: 'failed',
    })
    expect((await fx.rows('webhook_deliveries'))[0]).toMatchObject({
      status: 'pending',
      last_error: 'too_many_redirects',
      last_status: null,
    })
  })

  it('treats a 3xx without Location (or one the client does not follow) as http_status, retried', async () => {
    const server = await receiver((request, response) => {
      request.resume()
      if (request.url === '/bare') response.writeHead(307).end()
      else response.writeHead(300, { location: '/elsewhere' }).end()
    })
    const fx = await guardedApp(() => ['127.0.0.1'], {}, server.port)
    await endpoint(fx, { url: `http://hooks.receiver.example:${server.port}/bare` })
    await endpoint(fx, { url: `http://hooks.receiver.example:${server.port}/choices` })
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
    expect([...server.hits].sort()).toEqual(['/bare', '/choices'])
    const attempts = await fx.rows('webhook_attempts')
    expect(attempts.map((row) => [row['status_code'], row['error']]).sort()).toEqual([
      [300, 'http_status'],
      [307, 'http_status'],
    ])
    const deliveries = await fx.rows('webhook_deliveries')
    expect(deliveries.map((row) => row['status'])).toEqual(['pending', 'pending'])
  })

  it('delivers to the allowed receiver with the signed headers', async () => {
    const seen: Record<string, string | string[] | undefined>[] = []
    const server = await receiver((request, response) => {
      seen.push(request.headers)
      request.resume()
      request.on('end', () => response.writeHead(204).end())
    })
    const fx = await guardedApp(() => ['127.0.0.1'], {}, server.port)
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
        endpoints: { allowHttp: true, allowIpLiterals: true, ports: [server.port] },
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
    const fx = await guardedApp(
      () => ['127.0.0.1'],
      { delivery: { maxResponseBytes: 1024 } },
      server.port,
    )
    await endpoint(fx, { url: `http://hooks.receiver.example:${server.port}/in` })
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
    expect((await fx.rows('webhook_attempts'))[0]?.['error']).toBe('response_too_large')
    expect((await fx.rows('webhook_deliveries'))[0]?.['status']).toBe('pending')
  })

  it('times out a receiver that never answers', async () => {
    const server = await receiver(() => {
      // Never answers.
    })
    const fx = await guardedApp(() => ['127.0.0.1'], { delivery: { timeoutMs: 1000 } }, server.port)
    await endpoint(fx, { url: `http://hooks.receiver.example:${server.port}/in` })
    const started = Date.now()
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
    expect(Date.now() - started).toBeLessThan(10_000)
    expect((await fx.rows('webhook_attempts'))[0]?.['error']).toBe('timeout')
  })
})

/** An app whose delivery client is the package's own, with some options overridden. */
async function ownClientApp(
  options: Partial<DeliveryClientOptions>,
  endpoints: Record<string, unknown> = {},
  delivery: Record<string, unknown> = {},
): Promise<WebhooksApp> {
  return webhooksApp({
    realHttp: true,
    settings: { events: { 'invoice.paid': {} }, endpoints, delivery },
    before: (app) => {
      app.container.value(
        WebhookHttpClientToken,
        createDeliveryClient({
          ports: [443],
          allow: [],
          timeoutMs: 15_000,
          maxResponseBytes: 1_048_576,
          ...options,
        }),
      )
    },
  })
}

describe("the package's own client", () => {
  it('refuses the extra cloud host address in DNS answers, in every IPv6 form', async () => {
    for (const address of [
      '168.63.129.16',
      '::ffff:168.63.129.16',
      '::ffff:a83f:8110',
      '64:ff9b::a83f:8110',
      '2002:a83f:8110::1',
    ]) {
      const fx = await ownClientApp({ resolver: async () => [address] })
      await endpoint(fx, { url: 'https://wire.example.com/in' })
      await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
      expect((await fx.rows('webhook_attempts'))[0], address).toMatchObject({
        error: 'ssrf_blocked',
        status_code: null,
      })
      expect((await fx.rows('webhook_endpoints'))[0]?.['disabled_reason'], address).toBe(
        'address_blocked',
      )
    }
  })

  it('refuses a name with one public answer and the cloud host address', async () => {
    const fx = await ownClientApp({ resolver: async () => ['93.184.215.14', '168.63.129.16'] })
    await endpoint(fx, { url: 'https://mixed.example.com/in' })
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
    expect((await fx.rows('webhook_attempts'))[0]?.['error']).toBe('ssrf_blocked')
  })

  it('still refuses the framework set (mapped, NAT64, 6to4) through its resolver', async () => {
    for (const address of ['10.0.0.9', '::ffff:a9fe:a9fe', '64:ff9b::a00:1', '2002:7f00:1::']) {
      const fx = await ownClientApp({ resolver: async () => [address] })
      await endpoint(fx, { url: 'https://inner.example.com/in' })
      await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
      expect((await fx.rows('webhook_attempts'))[0]?.['error'], address).toBe('ssrf_blocked')
    }
  })

  it('resolves through c-ares and delivers to the allowed receiver', async () => {
    const server = await receiver((request, response) => {
      request.resume()
      request.on('end', () => response.writeHead(204).end())
    })
    const dns = await fakeDns({ 'hooks.receiver.example': ['127.0.0.1'] })
    const fx = await ownClientApp(
      { servers: [dns.server], allow: ['127.0.0.1'], ports: [server.port] },
      { allowHttp: true, ports: [server.port], allow: ['127.0.0.1'] },
    )
    await endpoint(fx, { url: `http://hooks.receiver.example:${server.port}/in` })
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
    expect((await fx.rows('webhook_deliveries'))[0]?.['status']).toBe('succeeded')
    expect(server.hits).toEqual(['/in'])
    expect(dns.queries.map((q) => q.type).sort()).toEqual([1, 28])
  })

  it('refuses a c-ares answer with the cloud host address and connects nowhere', async () => {
    const dns = await fakeDns({ 'wire.example.com': ['168.63.129.16'] })
    const fx = await ownClientApp({ servers: [dns.server] })
    await endpoint(fx, { url: 'https://wire.example.com/in' })
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
    expect((await fx.rows('webhook_attempts'))[0]?.['error']).toBe('ssrf_blocked')
  })

  it('ends the attempt within the deadline when the nameserver never answers, sending nothing', async () => {
    const server = await receiver((_request, response) => {
      response.writeHead(204).end()
    })
    const dns = await fakeDns('silent')
    const fx = await ownClientApp(
      { servers: [dns.server], allow: ['127.0.0.1'], ports: [server.port], timeoutMs: 1000 },
      { allowHttp: true, ports: [server.port], allow: ['127.0.0.1'] },
      { timeoutMs: 1000 },
    )
    await endpoint(fx, { url: `http://silent.example.com:${server.port}/in` })
    const started = Date.now()
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
    expect(Date.now() - started).toBeLessThan(1000)
    expect(dns.queries.length).toBeGreaterThan(0)
    expect(server.hits).toEqual([])
    expect((await fx.rows('webhook_attempts'))[0]?.['error']).toBe('dns_failed')
    expect((await fx.rows('webhook_deliveries'))[0]?.['status']).toBe('pending')
  })

  it('bounds an app-bound client whose resolver never answers by the attempt deadline', async () => {
    const server = await receiver((_request, response) => {
      response.writeHead(204).end()
    })
    const fx = await webhooksApp({
      realHttp: true,
      settings: {
        events: { 'invoice.paid': {} },
        endpoints: { allowHttp: true, allow: ['127.0.0.1'], ports: [server.port] },
        delivery: { timeoutMs: 1000 },
      },
      before: (app) => {
        app.container.value(
          WebhookHttpClientToken,
          new HttpClient({ resolver: () => new Promise<readonly string[]>(() => undefined) }),
        )
      },
    })
    await endpoint(fx, { url: `http://hang.example.com:${server.port}/in` })
    const started = Date.now()
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
    const took = Date.now() - started
    expect(took).toBeGreaterThanOrEqual(900)
    expect(took).toBeLessThan(3000)
    expect(server.hits).toEqual([])
    expect((await fx.rows('webhook_attempts'))[0]?.['error']).toBe('timeout')
    expect((await fx.rows('webhook_deliveries'))[0]?.['status']).toBe('pending')
  })
})

describe('ports at send time', () => {
  it('refuses a port outside endpoints.ports before anything is resolved or sent', async () => {
    let resolved = 0
    const fx = await ownClientApp({
      resolver: async () => {
        resolved += 1
        return ['93.184.215.14']
      },
    })
    await endpoint(fx, { url: 'https://hooks.receiver.example:8443/in' })
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
    expect(resolved).toBe(0)
    expect((await fx.rows('webhook_attempts'))[0]).toMatchObject({ error: 'invalid_url' })
    // Failed for good, not retried; the endpoint stays enabled (a setting, not an attack).
    expect((await fx.rows('webhook_deliveries'))[0]?.['status']).toBe('failed')
    expect((await fx.rows('webhook_endpoints'))[0]?.['disabled_reason']).toBeNull()
  })

  it('applies the ports to an app-bound client too', async () => {
    const fx = await webhooksApp({ settings: { events: { 'invoice.paid': {} } } })
    await endpoint(fx, { url: 'https://hooks.receiver.example:444/in' })
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
    fx.http.assertNothingSent()
    expect((await fx.rows('webhook_attempts'))[0]?.['error']).toBe('invalid_url')
  })

  it('refuses http on port 80 once allowHttp is off (the default ports are [443])', async () => {
    const fx = await webhooksApp({ settings: { events: { 'invoice.paid': {} } } })
    await endpoint(fx, { url: 'http://hooks.receiver.example/in' })
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
    fx.http.assertNothingSent()
    expect((await fx.rows('webhook_attempts'))[0]?.['error']).toBe('invalid_url')
  })
})

describe('host rules at send time (app-bound client)', () => {
  it('refuses single-label, trailing-dot internal and refused literal hosts, sending nothing', async () => {
    for (const url of [
      'https://intranet/in',
      'https://intranet./in',
      'https://metadata.google.internal/in',
      'https://[::ffff:a83f:8110]/in',
      'https://168.63.129.16/in',
    ]) {
      const fx = await webhooksApp({ settings: { events: { 'invoice.paid': {} } } })
      await endpoint(fx, { url })
      await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
      fx.http.assertNothingSent()
      expect((await fx.rows('webhook_attempts'))[0]?.['error'], url).toBe('ssrf_blocked')
      expect((await fx.rows('webhook_endpoints'))[0]?.['disabled_reason'], url).toBe(
        'address_blocked',
      )
    }
  })
})
