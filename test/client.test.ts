/**
 * The delivery client's rules as units (RFC-0035 §6.1 step 3, §8, §10, §16 Q6): the extra
 * refused addresses and their IPv6 forms, the app's own host, `endpoints.allow`, ports and host
 * rules before each attempt, the c-ares resolver against a local DNS server, the URL rules when an
 * endpoint is saved, the settings for ports and `maxResponseBytes`, and the boot warnings.
 */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { Application, defineConfig, HttpClient } from '@strutvane/framework'
import { LoggerToken } from '@strutvane/framework/core'
import { describe, expect, it } from 'vitest'
import {
  AddressRules,
  EXTRA_REFUSED_ADDRESSES,
  embeddedIpv4,
  normalizeHost,
} from '../src/address.ts'
import {
  checkTarget,
  createDeliveryClient,
  guardResolver,
  RefusedAddressError,
} from '../src/client.ts'
import { checkCreate, checkUpdate } from '../src/input.ts'
import { WebhooksServiceProvider } from '../src/provider.ts'
import { createDnsResolver, dnsTimeoutMs } from '../src/resolver.ts'
import { sendAttempt } from '../src/sender.ts'
import { DEFAULT_MAX_RESPONSE_BYTES, resolveSettings } from '../src/settings.ts'
import { effectivePort, urlIssues } from '../src/url.ts'
import { APP_KEY, MemoryLogger, onCleanup, tempDir, webhooksApp } from './helpers/app.ts'
import { fakeDns } from './helpers/dns.ts'

const codes = (issues: readonly { code: string }[]): string[] => issues.map((i) => i.code)

describe('address rules', () => {
  it('finds the IPv4 address in mapped, translated, compatible, NAT64 and 6to4 forms', () => {
    expect(embeddedIpv4('::ffff:a00:1')).toBe('10.0.0.1')
    expect(embeddedIpv4('[::ffff:10.0.0.1]')).toBe('10.0.0.1')
    expect(embeddedIpv4('::ffff:0:a9fe:a9fe')).toBe('169.254.169.254')
    expect(embeddedIpv4('::a83f:8110')).toBe('168.63.129.16')
    expect(embeddedIpv4('64:ff9b::a83f:8110')).toBe('168.63.129.16')
    expect(embeddedIpv4('2002:a83f:8110::1')).toBe('168.63.129.16')
    for (const plain of ['::', '::1', '2001:db8::1', 'fe80::1%1', '10.0.0.1', 'nope'])
      expect(embeddedIpv4(plain), plain).toBeUndefined()
  })

  it('refuses the extra cloud host address in every form, unless a range allows it', () => {
    expect(EXTRA_REFUSED_ADDRESSES).toContain('168.63.129.16/32')
    const rules = new AddressRules({})
    for (const address of [
      '168.63.129.16',
      '::ffff:168.63.129.16',
      '[::ffff:a83f:8110]',
      '64:ff9b::a83f:8110',
      '2002:a83f:8110:ffff::',
    ])
      expect(rules.refusesAddress(address), address).toBe(true)
    for (const address of ['168.63.129.17', '93.184.215.14', '2001:db8::1', 'hooks.example.com'])
      expect(rules.refusesAddress(address), address).toBe(false)
    const allowed = new AddressRules({ allow: ['168.63.129.0/24', 'bad/entry/x', 'x/99'] })
    expect(allowed.refusesAddress('168.63.129.16')).toBe(false)
  })

  it("refuses the app's own host by name, and by address when APP_URL is a literal", () => {
    const named = new AddressRules({ appHost: 'App.Example.com.' })
    expect(named.refusesHost('app.example.com')).toBe(true)
    expect(named.refusesHost('APP.EXAMPLE.COM.')).toBe(true)
    expect(named.refusesHost('api.example.com')).toBe(false)
    expect(
      new AddressRules({ appHost: 'app.example.com', allow: ['*.example.com'] }).refusesHost(
        'app.example.com',
      ),
    ).toBe(false)
    expect(new AddressRules({ appHost: '' }).refusesHost('')).toBe(false)
    const literal = new AddressRules({ appHost: '203.0.113.9' })
    expect(literal.refusesAddress('203.0.113.9')).toBe(true)
    expect(literal.refusesAddress('::ffff:cb00:7109')).toBe(true)
    const v6 = new AddressRules({ appHost: '[2001:db8::5]' })
    expect(v6.refusesAddress('2001:db8::5')).toBe(true)
    expect(
      new AddressRules({ appHost: '203.0.113.9', allow: ['203.0.113.9'] }).refusesAddress(
        '203.0.113.9',
      ),
    ).toBe(false)
  })

  it('matches allowed hosts exactly or by *.domain, never the bare domain of a wildcard', () => {
    const rules = new AddressRules({ allow: ['Hooks.Example.com', '*.partner.example'] })
    expect(rules.hostAllowed('hooks.example.com.')).toBe(true)
    expect(rules.hostAllowed('a.partner.example')).toBe(true)
    expect(rules.hostAllowed('partner.example')).toBe(false)
    expect(rules.hostAllowed('evilhooks.example.com')).toBe(false)
    expect(normalizeHost('A.B.')).toBe('a.b')
  })
})

describe('checkTarget (before every attempt)', () => {
  const rules = { ports: [443], allow: [], appHost: 'app.example.com' }

  it('lets an internal name through only when endpoints.allow lists it (A-22)', () => {
    const local = { ports: [4599], allow: ['host.docker.internal'], allowHttp: true }
    expect(checkTarget('http://host.docker.internal:4599/hook', local)).toBeUndefined()
    expect(checkTarget('http://other.docker.internal:4599/hook', local)).toBe('ssrf_blocked')
    expect(checkTarget('http://host.docker.internal:4599/hook', { ...local, allow: [] })).toBe(
      'ssrf_blocked',
    )
  })

  it('lets a public https URL through', () => {
    expect(checkTarget('https://hooks.example.com/in', rules)).toBeUndefined()
    expect(
      checkTarget('https://203.0.113.7/in', { ...rules, allowIpLiterals: true }),
    ).toBeUndefined()
  })

  it('re-applies allowHttp and allowIpLiterals at send time (a saved URL after the setting changed)', () => {
    // http on 443 was accepted while allowHttp was on: never sent in clear text once it is off.
    expect(checkTarget('http://hooks.example.com:443/in', rules)).toBe('invalid_url')
    expect(checkTarget('http://hooks.example.com/in', { ...rules, ports: [80, 443] })).toBe(
      'invalid_url',
    )
    expect(
      checkTarget('http://hooks.example.com/in', { ...rules, ports: [80], allowHttp: true }),
    ).toBeUndefined()
    expect(checkTarget('ftp://hooks.example.com:443/in', { ...rules, allowHttp: true })).toBe(
      'invalid_url',
    )
    // A literal saved while allowIpLiterals was on is blocked (and its endpoint disabled) after.
    expect(checkTarget('https://203.0.113.7/in', rules)).toBe('ssrf_blocked')
    expect(checkTarget('https://[2001:db8::1]/in', rules)).toBe('ssrf_blocked')
  })

  it('refuses ports outside endpoints.ports as invalid_url (failed, not disabled)', () => {
    expect(checkTarget('https://hooks.example.com:8443/in', rules)).toBe('invalid_url')
    expect(checkTarget('http://hooks.example.com/in', rules)).toBe('invalid_url')
    expect(
      checkTarget('http://hooks.example.com/in', { ...rules, ports: [80], allowHttp: true }),
    ).toBeUndefined()
    expect(checkTarget('nope', rules)).toBe('invalid_url')
    expect(effectivePort(new URL('http://a.example/'))).toBe(80)
    expect(effectivePort(new URL('https://a.example:8443/'))).toBe(8443)
  })

  it("refuses the app's own host, single-label and internal names and refused literals", () => {
    for (const url of [
      'https://app.example.com/in',
      'https://APP.example.com./in',
      'https://intranet/in',
      'https://intranet./in',
      'https://api.internal/in',
      // An empty label: a second trailing dot, or one in the middle.
      'https://api.internal../in',
      'https://localhost../in',
      'https://intranet../in',
      'https://a..example.com/in',
      'https://168.63.129.16/in',
      'https://[64:ff9b::a83f:8110]/in',
    ])
      expect(checkTarget(url, rules), url).toBe('ssrf_blocked')
    expect(
      checkTarget('https://app.example.com/in', { ...rules, allow: ['app.example.com'] }),
    ).toBeUndefined()
  })
})

describe('sendAttempt', () => {
  const request = {
    messageId: 'msg_1',
    timestamp: 1_766_916_000,
    body: '{}',
    secrets: [`whsec_${Buffer.alloc(24, 1).toString('base64')}`], // trufflehog:ignore
  }
  const limits = { timeoutMs: 1000, maxResponseBytes: 1024, allow: [], ports: [443] }

  it('sends nothing to a refused target, whatever client the app bound', async () => {
    const http = new HttpClient().fake({ '*': { status: 204 } })
    const own = await sendAttempt(
      http,
      { ...request, url: 'https://app.example.com/in' },
      { ...limits, appHost: 'app.example.com' },
      Date.now(),
    )
    expect(own.verdict).toEqual({
      kind: 'disable',
      error: 'ssrf_blocked',
      reason: 'address_blocked',
    })
    const port = await sendAttempt(
      http,
      { ...request, url: 'https://hooks.example.com:444/in' },
      limits,
      Date.now(),
    )
    expect(port.verdict).toEqual({ kind: 'fail', error: 'invalid_url' })
    http.assertNothingSent()
    const sent = await sendAttempt(
      http,
      { ...request, url: 'https://hooks.example.com/in' },
      limits,
      0,
    )
    expect(sent.verdict.kind).toBe('succeeded')
    http.assertSentCount(1)
  })

  it('reaches every port endpoints.ports allows through its own client (framework 0.7 ports)', async () => {
    // Framework 0.7's client reaches only 80 and 443 unless told otherwise (RFC-0042 N1); the
    // delivery client hands it endpoints.ports, so an operator's extra port keeps working.
    const rules = { ...limits, ports: [443, 8443] }
    const own = createDeliveryClient({ ...rules, resolver: async () => ['93.184.215.14'] })
    own.fake({ '*': { status: 204 } })
    const sent = await sendAttempt(
      own,
      { ...request, url: 'https://hooks.example.com:8443/in' },
      rules,
      0,
    )
    expect(sent.verdict.kind).toBe('succeeded')
    own.assertSentCount(1)
  })

  it('turns a refused DNS answer into ssrf_blocked, and other resolver errors into dns_failed', async () => {
    const blocked = new HttpClient({
      resolver: guardResolver(async () => ['168.63.129.16'], { allow: [] }),
    })
    const one = await sendAttempt(
      blocked,
      { ...request, url: 'https://w.example.com/in' },
      limits,
      0,
    )
    expect(one.verdict).toMatchObject({ error: 'ssrf_blocked' })
    const failing = new HttpClient({
      resolver: async () => {
        throw Object.assign(new Error('x'), { code: 'ENOTFOUND' })
      },
    })
    const two = await sendAttempt(
      failing,
      { ...request, url: 'https://w.example.com/in' },
      limits,
      0,
    )
    expect(two.verdict).toEqual({ kind: 'retry', error: 'dns_failed' })
  })

  it('lets an allowed host through the guard unchecked', async () => {
    const guarded = guardResolver(async () => ['168.63.129.16'], { allow: ['wire.example.com'] })
    expect(await guarded('wire.example.com')).toEqual(['168.63.129.16'])
    await expect(
      guardResolver(async () => ['168.63.129.16'], { allow: [] })('w.example'),
    ).rejects.toBeInstanceOf(RefusedAddressError)
  })
})

describe('the c-ares resolver', () => {
  it('caps the DNS timeout at min(5 s, timeoutMs / 3)', () => {
    expect(dnsTimeoutMs(15_000)).toBe(5000)
    expect(dnsTimeoutMs(60_000)).toBe(5000)
    expect(dnsTimeoutMs(3_000)).toBe(1000)
    expect(dnsTimeoutMs(1_000)).toBe(333)
    expect(dnsTimeoutMs(1)).toBe(1)
  })

  it('answers with IPv4 first, and asks for A and AAAA', async () => {
    const dns = await fakeDns({ 'hooks.example.com': ['93.184.215.14', '93.184.215.15'] })
    const resolve = createDnsResolver({ timeoutMs: 2000, servers: [dns.server] })
    expect(await resolve('hooks.example.com')).toEqual(['93.184.215.14', '93.184.215.15'])
    expect(dns.queries.map((q) => q.type).sort()).toEqual([1, 28])
  })

  it('rejects when no family answered', async () => {
    const dns = await fakeDns({})
    const resolve = createDnsResolver({ timeoutMs: 2000, servers: [dns.server] })
    await expect(resolve('missing.example.com')).rejects.toMatchObject({
      code: expect.any(String),
    })
  })

  it('gives up at its timeout when the nameserver never answers', async () => {
    const dns = await fakeDns('silent')
    const resolve = createDnsResolver({ timeoutMs: 200, servers: [dns.server, dns.server] })
    const started = Date.now()
    await expect(resolve('slow.example.com')).rejects.toMatchObject({ code: 'ETIMEOUT' })
    expect(Date.now() - started).toBeLessThan(1000)
  })
})

describe('URL rules when an endpoint is saved', () => {
  const settings = resolveSettings(
    { events: { 'invoice.paid': {} } },
    { appUrl: 'https://App.Example.com./' },
  )

  it('refuses a port outside endpoints.ports (url_port_not_allowed)', () => {
    expect(codes(urlIssues('https://hooks.example.com:8443/in', settings.endpoints))).toEqual([
      'url_port_not_allowed',
    ])
    expect(urlIssues('https://hooks.example.com:443/in', settings.endpoints)).toEqual([])
    const open = resolveSettings({ endpoints: { allowHttp: true } }).endpoints
    expect(urlIssues('http://hooks.example.com/in', open)).toEqual([])
    expect(codes(urlIssues('http://hooks.example.com:8080/in', open))).toEqual([
      'url_port_not_allowed',
    ])
    const custom = resolveSettings({ endpoints: { ports: [8443] } }).endpoints
    expect(urlIssues('https://hooks.example.com:8443/in', custom)).toEqual([])
    expect(codes(urlIssues('https://hooks.example.com/in', custom))).toEqual([
      'url_port_not_allowed',
    ])
    expect(() =>
      checkCreate({ url: 'https://hooks.example.com:9000/in', events: ['invoice.paid'] }, settings),
    ).toThrow(expect.objectContaining({ code: 'webhooks_validation_failed' }))
    expect(() => checkUpdate({ url: 'https://hooks.example.com:9000/in' }, settings)).toThrow(
      expect.objectContaining({ code: 'webhooks_validation_failed' }),
    )
  })

  it("refuses the app's own host unless endpoints.allow lists it", () => {
    expect(codes(urlIssues('https://app.example.com/in', settings.endpoints))).toEqual([
      'url_host_not_allowed',
    ])
    expect(codes(urlIssues('https://APP.example.com./in', settings.endpoints))).toEqual([
      'url_host_not_allowed',
    ])
    const allowed = resolveSettings(
      { endpoints: { allow: ['app.example.com'] } },
      { appUrl: 'https://app.example.com' },
    ).endpoints
    expect(urlIssues('https://app.example.com/in', allowed)).toEqual([])
  })

  it('refuses single-label hosts, with or without a trailing dot', () => {
    for (const url of ['https://intranet/in', 'https://intranet./in', 'https://Billing./in'])
      expect(codes(urlIssues(url, settings.endpoints)), url).toEqual(['url_host_not_allowed'])
    expect(urlIssues('https://hooks.example.com./in', settings.endpoints)).toEqual([])
  })

  it('refuses hosts with an empty label (two trailing dots, or two dots inside)', () => {
    for (const url of [
      'https://api.internal../in',
      'https://localhost../in',
      'https://intranet../in',
      'https://a..example.com/in',
      'https://hooks.example.com../in',
    ])
      expect(
        urlIssues(url, settings.endpoints).map((i) => [i.code, i.params?.['reason']]),
        url,
      ).toEqual([['url_host_not_allowed', 'internal_name']])
  })

  it('refuses allow wildcards wider than two labels', () => {
    for (const allow of [
      ['*'],
      ['*.com'],
      ['*.'],
      ['a.*.example.com'],
      ['*.*.example.com'],
      ['*.com.'],
    ])
      expect(() => resolveSettings({ endpoints: { allow } }), allow[0]).toThrow('endpoints.allow')
    expect(
      resolveSettings({ endpoints: { allow: ['*.hooks.example.com'] } }).endpoints.allow,
    ).toEqual(['*.hooks.example.com'])
  })

  it('refuses the extra cloud address as a literal in every form when literals are allowed', () => {
    const literals = resolveSettings({ endpoints: { allowIpLiterals: true } }).endpoints
    for (const url of [
      'https://168.63.129.16/in',
      'https://[::ffff:168.63.129.16]/in',
      'https://[64:ff9b::a83f:8110]/in',
      'https://[2002:a83f:8110::]/in',
    ])
      expect(codes(urlIssues(url, literals)), url).toEqual(['url_host_not_allowed'])
    expect(urlIssues('https://203.0.113.7/in', literals)).toEqual([])
    const own = resolveSettings(
      { endpoints: { allowIpLiterals: true } },
      { appUrl: 'http://203.0.113.9:3000' },
    ).endpoints
    expect(codes(urlIssues('https://[::ffff:203.0.113.9]/in', own))).toEqual([
      'url_host_not_allowed',
    ])
  })
})

describe('settings: ports, maxResponseBytes, appHost', () => {
  it('defaults ports to [443], plus 80 with allowHttp, and maxResponseBytes to 1 MiB', () => {
    const plain = resolveSettings(undefined)
    expect(plain.endpoints.ports).toEqual([443])
    expect(plain.endpoints.appHost).toBeUndefined()
    expect(plain.delivery.maxResponseBytes).toBe(DEFAULT_MAX_RESPONSE_BYTES)
    expect(DEFAULT_MAX_RESPONSE_BYTES).toBe(1_048_576)
    expect(resolveSettings({ endpoints: { allowHttp: true } }).endpoints.ports).toEqual([443, 80])
    expect(resolveSettings({ endpoints: { ports: [8443, 8443, 443] } }).endpoints.ports).toEqual([
      8443, 443,
    ])
    expect(
      resolveSettings({ delivery: { maxResponseBytes: 4_194_304 } }).delivery.maxResponseBytes,
    ).toBe(4_194_304)
  })

  it('takes the host of APP_URL, ignoring an unusable one', () => {
    expect(
      resolveSettings({}, { appUrl: 'https://App.Example.com.:8080/x' }).endpoints.appHost,
    ).toBe('app.example.com')
    expect(resolveSettings({}, { appUrl: 'not a url' }).endpoints.appHost).toBeUndefined()
    expect(
      resolveSettings({}, { appUrl: 'mailto:x@example.com' }).endpoints.appHost,
    ).toBeUndefined()
  })

  it('refuses bad ports and maxResponseBytes, naming the setting', () => {
    for (const ports of [[], [0], [65_536], [1.5], ['443'], 443, Array(21).fill(443)])
      expect(() => resolveSettings({ endpoints: { ports } }), String(ports)).toThrow(
        expect.objectContaining({
          code: 'webhooks_invalid_config',
          message: expect.stringContaining('endpoints.ports'),
        }),
      )
    for (const bytes of [1023, 4_194_305])
      expect(() => resolveSettings({ delivery: { maxResponseBytes: bytes } })).toThrow(
        expect.objectContaining({ message: expect.stringContaining('delivery.maxResponseBytes') }),
      )
  })
})

describe('boot warnings (RFC-0035 §16 Q6)', () => {
  const warning = 'webhooks: endpoints.allowHttp is on outside the local environment'

  it('warns when allowHttp is on outside local, and not otherwise', async () => {
    const on = await webhooksApp({ settings: { endpoints: { allowHttp: true } } })
    expect(on.logger.messages('warn')).toContain(warning)
    const off = await webhooksApp({ settings: {} })
    expect(off.logger.messages('warn')).not.toContain(warning)
  })

  it('stays quiet in the local environment, and warns about NODE_TLS_REJECT_UNAUTHORIZED=0', async () => {
    const logger = await bootPlain({ APP_ENV: 'local', NODE_TLS_REJECT_UNAUTHORIZED: '0' })
    expect(logger.messages('warn')).not.toContain(warning)
    expect(logger.messages('warn')).toContain(
      'webhooks: NODE_TLS_REJECT_UNAUTHORIZED=0 turns off TLS certificate checks',
    )
  })

  it('reads the app host from config/app.ts', async () => {
    // routes off: a second register() after boot must not add routes.
    const fx = await webhooksApp({ settings: { routes: false } })
    const provider = new WebhooksServiceProvider()
    provider.register(fx.app)
    expect(provider.settings?.endpoints.appHost).toBe('localhost')
  })

  it('stops the boot on an allow-list entry the client refuses', async () => {
    await expect(webhooksApp({ settings: { endpoints: { allow: ['a..b'] } } })).rejects.toThrow(
      /allow/,
    )
  })
})

/** Boot an app with only the webhooks provider and `allowHttp` on (no database needed). */
async function bootPlain(env: Readonly<Record<string, string>>): Promise<MemoryLogger> {
  const basePath = tempDir('webhooks-plain-')
  for (const dir of [
    ['storage', 'framework'],
    ['storage', 'logs'],
  ])
    mkdirSync(join(basePath, ...dir), { recursive: true })
  const app = Application.configure({
    basePath,
    env: { APP_KEY, APP_URL: 'http://localhost', ...env },
  })
    .withConfig({
      app: defineConfig(() => ({
        name: 'webhooks',
        env: env['APP_ENV'] ?? 'testing',
        debug: false,
        url: 'http://localhost',
        key: APP_KEY,
      })),
      webhooks: defineConfig(() => ({ endpoints: { allowHttp: true } })),
    })
    .withProviders([WebhooksServiceProvider])
    .create()
  const logger = new MemoryLogger()
  app.container.value(LoggerToken, logger)
  await app.boot()
  onCleanup(async () => {
    await app.shutdown()
  })
  return logger
}
