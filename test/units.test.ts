/**
 * The pure parts, without an app: signatures (with the Standard Webhooks test vector and fuzzing),
 * names, the retry rules, the endpoint URL rules (with the usual SSRF spellings), payloads, input
 * validation and the settings.
 */
import { createHmac } from 'node:crypto'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  errorFields,
  ISSUE_MESSAGES,
  issue,
  isTenantRequired,
  isUniqueViolation,
  PROBLEMS,
  WebhooksError,
} from '../src/errors.ts'
import { checkCreate, checkUpdate, MAX_SUBSCRIPTIONS } from '../src/input.ts'
import {
  hasControlCharacters,
  isEventName,
  isOwnEvent,
  isTenantId,
  MESSAGE_ID,
  messageIdFor,
  publicId,
} from '../src/names.ts'
import { buildBody, dataFor, isModelPayload } from '../src/payload.ts'
import {
  MAX_RETRY_AFTER_SECONDS,
  nextDelaySeconds,
  parseRetryAfter,
  verdictForError,
  verdictForStatus,
} from '../src/retry.ts'
import { DEFAULT_BACKOFF, type EventSettings, resolveSettings } from '../src/settings.ts'
import {
  generateSecret,
  isSecret,
  MAX_SIGNATURES,
  parseSignatures,
  secretKey,
  sign,
  signatureHeader,
  verifySignature,
} from '../src/signature.ts'
import { displayUrl, isInternalName, isIpLiteral, urlIssues } from '../src/url.ts'

const RULES = { allowHttp: false, allowIpLiterals: false }
const codes = (issues: readonly { readonly code: string }[]): string[] => issues.map((i) => i.code)

describe('signatures', () => {
  // The test vector from the Standard Webhooks reference libraries (secret, id, timestamp, body
  // and the expected v1 signature are all published there). trufflehog:ignore
  const VECTOR_SECRET = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw' // trufflehog:ignore
  const VECTOR_ID = 'msg_p5jXN8AQM9LWM0D4loKWxJek'
  const VECTOR_TS = 1614265330
  const VECTOR_BODY = '{"test": 2432232314}'
  const VECTOR_SIG = 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=' // trufflehog:ignore

  it('matches the Standard Webhooks reference vector', () => {
    expect(sign(VECTOR_SECRET, VECTOR_ID, VECTOR_TS, VECTOR_BODY)).toBe(VECTOR_SIG)
    expect(verifySignature([VECTOR_SECRET], VECTOR_SIG, VECTOR_ID, VECTOR_TS, VECTOR_BODY)).toBe(
      true,
    )
  })

  it('generates whsec_ secrets of 32 random bytes', () => {
    const a = generateSecret()
    const b = generateSecret()
    expect(a).not.toBe(b)
    expect(a.startsWith('whsec_')).toBe(true)
    expect(secretKey(a)?.length).toBe(32)
    expect(isSecret(a)).toBe(true)
  })

  it('refuses malformed and short secrets', () => {
    for (const bad of [
      undefined,
      42,
      '',
      'whsec_',
      'abc',
      `whsec_${Buffer.alloc(8).toString('base64')}`,
      `whsec_${Buffer.alloc(80).toString('base64')}`,
      'whsec_not base64!!',
      `whsec_${'A'.repeat(200)}`,
    ])
      expect(isSecret(bad)).toBe(false)
    expect(() => sign('nope', 'msg_1', 1, 'x')).toThrow(TypeError)
  })

  it('signs with every secret during a rotation and verifies with either', () => {
    const current = generateSecret()
    const previous = generateSecret()
    const header = signatureHeader([current, previous], 'msg_a', 100, 'body')
    expect(header.split(' ')).toHaveLength(2)
    expect(verifySignature([current], header, 'msg_a', 100, 'body')).toBe(true)
    expect(verifySignature([previous], header, 'msg_a', 100, 'body')).toBe(true)
    expect(verifySignature([generateSecret()], header, 'msg_a', 100, 'body')).toBe(false)
  })

  it('fails on any change to the id, the timestamp or a single byte of the body', () => {
    const secret = generateSecret()
    const header = sign(secret, 'msg_a', 100, '{"a":1}')
    expect(verifySignature([secret], header, 'msg_b', 100, '{"a":1}')).toBe(false)
    expect(verifySignature([secret], header, 'msg_a', 101, '{"a":1}')).toBe(false)
    expect(verifySignature([secret], header, 'msg_a', 100, '{"a":2}')).toBe(false)
    expect(verifySignature([secret], header, 'msg_a', 100, '{"a":1} ')).toBe(false)
  })

  it('ignores other signature versions and refuses malformed headers', () => {
    const secret = generateSecret()
    const v1 = sign(secret, 'msg_a', 1, 'x')
    expect(parseSignatures(`v2a,abcd ${v1}`)).toHaveLength(1)
    expect(verifySignature([secret], `v1a,AAAA ${v1}`, 'msg_a', 1, 'x')).toBe(true)
    for (const bad of [
      '',
      'v1',
      ',abc',
      'v1,',
      'v1,not base64!',
      'V1,abcd',
      'x'.repeat(5000),
      Array.from({ length: MAX_SIGNATURES + 1 }, () => v1).join(' '),
    ])
      expect(parseSignatures(bad)).toBeUndefined()
    expect(verifySignature([secret], 'v2a,abcd', 'msg_a', 1, 'x')).toBe(false)
    // A truncated digest never reaches timingSafeEqual (unequal lengths).
    expect(verifySignature([secret], 'v1,AAAA', 'msg_a', 1, 'x')).toBe(false)
  })

  it('never verifies a random header, and always verifies its own signature (fuzzed)', () => {
    const secret = generateSecret()
    fc.assert(
      fc.property(fc.string({ maxLength: 300 }), fc.string({ maxLength: 200 }), (header, body) => {
        expect(verifySignature([secret], header, 'msg_x', 5, body)).toBe(false)
        expect(verifySignature([secret], sign(secret, 'msg_x', 5, body), 'msg_x', 5, body)).toBe(
          true,
        )
      }),
      { numRuns: 300 },
    )
  })

  it('computes HMAC-SHA256 over id.timestamp.body with the decoded key', () => {
    const secret = generateSecret()
    const key = secretKey(secret) ?? Buffer.alloc(0)
    const expected = createHmac('sha256', key).update('msg_q.9.hello').digest('base64')
    expect(sign(secret, 'msg_q', 9, 'hello')).toBe(`v1,${expected}`)
    expect(sign(secret, 'msg_q', 9, Buffer.from('hello'))).toBe(`v1,${expected}`)
  })
})

describe('names', () => {
  it('derives stable message ids from event ids', () => {
    expect(messageIdFor('0193B2A4-C0DE-7000-8000-00000000000A')).toBe(
      'msg_0193b2a4c0de7000800000000000000a',
    )
    const hashed = messageIdFor('order-17')
    expect(hashed).toMatch(MESSAGE_ID)
    expect(messageIdFor('order-17')).toBe(hashed)
    expect(messageIdFor('order-18')).not.toBe(hashed)
    // Only a canonical UUID keeps its hex; 32 hex digits in another shape are hashed.
    const bare = '0193b2a4c0de7000800000000000000a'
    expect(messageIdFor(bare)).not.toBe(`msg_${bare}`)
    expect(messageIdFor(bare)).toMatch(MESSAGE_ID)
    expect(messageIdFor('0193b2a4c0de-7000-8000-0000-00000000000a')).not.toBe(`msg_${bare}`)
    expect(isTenantId('0193B2A4-C0DE-7000-8000-00000000000A')).toBe(true)
    expect(isTenantId('acme')).toBe(false)
    expect(isTenantId(7)).toBe(false)
  })

  it('accepts only narrow event names and spots the package’s own events', () => {
    for (const good of ['invoice.paid', 'billing.invoice.paid', 'post_tag.created'])
      expect(isEventName(good)).toBe(true)
    for (const bad of [
      'invoice',
      'Invoice.paid',
      'invoice paid',
      'a.b.c.d.e',
      'x.'.repeat(70),
      7,
      'in\nvoice.paid',
    ])
      expect(isEventName(bad)).toBe(false)
    expect(isOwnEvent('webhook_delivery.created')).toBe(true)
    expect(isOwnEvent('webhooks.endpoint.disabled')).toBe(true)
    expect(isOwnEvent('invoice.paid')).toBe(false)
  })

  it('finds control characters', () => {
    expect(hasControlCharacters('plain text')).toBe(false)
    expect(hasControlCharacters('a\u0000b')).toBe(true)
    expect(hasControlCharacters('a\u0085b')).toBe(true)
    expect(hasControlCharacters('a b')).toBe(false)
    expect(hasControlCharacters('a b', true)).toBe(true)
  })
})

describe('retry rules', () => {
  const now = Date.UTC(2026, 11, 28)

  it('classifies statuses per the specification', () => {
    expect(verdictForStatus(200, null, now)).toEqual({ kind: 'succeeded' })
    expect(verdictForStatus(299, null, now)).toEqual({ kind: 'succeeded' })
    expect(verdictForStatus(301, null, now)).toEqual({ kind: 'retry', error: 'http_status' })
    expect(verdictForStatus(410, null, now)).toEqual({
      kind: 'disable',
      error: 'http_status',
      reason: 'gone',
    })
    expect(verdictForStatus(500, '60', now)).toEqual({ kind: 'retry', error: 'http_status' })
    expect(verdictForStatus(429, '120', now)).toEqual({
      kind: 'retry',
      error: 'http_status',
      retryAfterSeconds: 120,
    })
    expect(verdictForStatus(503, null, now)).toEqual({ kind: 'retry', error: 'http_status' })
  })

  it('classifies client errors', () => {
    expect(verdictForError('ssrf_blocked')).toEqual({
      kind: 'disable',
      error: 'ssrf_blocked',
      reason: 'address_blocked',
    })
    expect(verdictForError('invalid_url')).toEqual({ kind: 'fail', error: 'invalid_url' })
    expect(verdictForError('invalid_header')).toEqual({ kind: 'fail', error: 'invalid_header' })
    for (const code of [
      'timeout',
      'connection_failed',
      'dns_failed',
      'response_too_large',
      'too_many_redirects',
    ])
      expect(verdictForError(code)).toEqual({ kind: 'retry', error: code })
    expect(verdictForError(undefined)).toEqual({ kind: 'retry', error: 'send_failed' })
    expect(verdictForError('stray_request')).toEqual({ kind: 'retry', error: 'send_failed' })
  })

  it('reads Retry-After as seconds or a date, capped at a day', () => {
    expect(parseRetryAfter(null, now)).toBeUndefined()
    expect(parseRetryAfter(' 30 ', now)).toBe(30)
    expect(parseRetryAfter('999999999', now)).toBe(MAX_RETRY_AFTER_SECONDS)
    expect(parseRetryAfter(new Date(now + 90_000).toUTCString(), now)).toBe(90)
    expect(parseRetryAfter(new Date(now - 90_000).toUTCString(), now)).toBe(0)
    expect(parseRetryAfter('soon', now)).toBeUndefined()
    expect(parseRetryAfter('x'.repeat(100), now)).toBeUndefined()
  })

  it('backs off with jitter, repeats the last delay and honours Retry-After', () => {
    expect(nextDelaySeconds([5, 300], 1, undefined, () => 0.5)).toBe(5)
    expect(nextDelaySeconds([5, 300], 2, undefined, () => 0)).toBe(270)
    expect(nextDelaySeconds([5, 300], 2, undefined, () => 1)).toBe(330)
    expect(nextDelaySeconds([5, 300], 9, undefined, () => 0.5)).toBe(300)
    expect(nextDelaySeconds([5, 300], 1, 600, () => 0.5)).toBe(600)
    expect(nextDelaySeconds([5], 1, 2, () => 0.5)).toBe(5)
    expect(nextDelaySeconds([1], 1, undefined, () => 0)).toBe(1)
    expect(nextDelaySeconds(DEFAULT_BACKOFF, 0, undefined)).toBeGreaterThanOrEqual(4)
  })
})

describe('endpoint URL rules', () => {
  it('accepts a public https URL', () => {
    expect(urlIssues('https://hooks.example.com/in?x=1', RULES)).toEqual([])
  })

  it('refuses the usual ways to point at this machine or the internal network', () => {
    const refused: [string, string][] = [
      ['http://hooks.example.com/in', 'url_scheme_not_allowed'],
      ['ftp://hooks.example.com/in', 'url_scheme_not_allowed'],
      ['https://user:pass@hooks.example.com/in', 'url_credentials'], // trufflehog:ignore
      ['https://hooks.example.com/in#frag', 'url_fragment'],
      ['https://127.0.0.1/in', 'url_host_not_allowed'],
      ['https://2130706433/in', 'url_host_not_allowed'],
      ['https://0x7f.1/in', 'url_host_not_allowed'],
      ['https://0177.0.0.1/in', 'url_host_not_allowed'],
      ['https://169.254.169.254/latest/meta-data', 'url_host_not_allowed'],
      ['https://[::1]/in', 'url_host_not_allowed'],
      ['https://[::ffff:127.0.0.1]/in', 'url_host_not_allowed'],
      ['https://localhost/in', 'url_host_not_allowed'],
      ['https://LOCALHOST./in', 'url_host_not_allowed'],
      ['https://api.localhost/in', 'url_host_not_allowed'],
      ['https://printer.local/in', 'url_host_not_allowed'],
      ['https://metadata.google.internal/in', 'url_host_not_allowed'],
      ['https://intranet/in', 'url_host_not_allowed'],
      ['https://router.home.arpa/in', 'url_host_not_allowed'],
    ]
    for (const [url, code] of refused) expect(codes(urlIssues(url, RULES)), url).toContain(code)
  })

  it('refuses non-strings, empty, long, control characters and unparsable URLs', () => {
    expect(codes(urlIssues(undefined, RULES))).toEqual(['required'])
    expect(codes(urlIssues(7, RULES))).toEqual(['invalid_type'])
    expect(codes(urlIssues(`https://a.example.com/${'x'.repeat(2100)}`, RULES))).toEqual([
      'too_long',
    ])
    expect(codes(urlIssues('https://a.example.com/\nx', RULES))).toEqual(['invalid_characters'])
    expect(codes(urlIssues('https://a.example.com/ x', RULES))).toEqual(['invalid_characters'])
    expect(codes(urlIssues('not a url', RULES))).toEqual(['invalid_characters'])
    expect(codes(urlIssues('nope', RULES))).toEqual(['invalid_url'])
  })

  it('lets the app opt in to http and IP literals (the SSRF guard still runs at send)', () => {
    const open = { allowHttp: true, allowIpLiterals: true }
    expect(urlIssues('http://203.0.113.7/in', open)).toEqual([])
    expect(isIpLiteral('[fe80::1]')).toBe(true)
    expect(isInternalName('hooks.example.com')).toBe(false)
  })

  it('displays URLs without their query (a token may live there)', () => {
    expect(displayUrl('https://h.example.com/in?token=abc')).toBe('https://h.example.com/in')
    expect(displayUrl('nope')).toBe('(invalid url)')
  })
})

describe('payloads', () => {
  const event = (fields?: string[]): EventSettings => ({
    name: 'post.created',
    description: '',
    fields,
    listen: true,
    permission: undefined,
    tenant: 'event',
  })
  const model = {
    table: 'posts',
    model: 'Post',
    key: 3,
    record: { id: 3, title: 'Hi', password: 'hash' },
  }

  it('sends only the listed fields of a model event, or only its id', () => {
    expect(isModelPayload(model)).toBe(true)
    expect(dataFor(event(['id', 'title', 'missing']), model)).toEqual({ id: 3, title: 'Hi' })
    expect(dataFor(event(), model)).toEqual({ id: 3 })
  })

  it('adds changed (narrowed to fields) and soft to a model event, and checks their types', () => {
    const updated = { ...model, changed: ['title', 'password'] }
    expect(dataFor(event(['id', 'title']), updated)).toEqual({
      id: 3,
      title: 'Hi',
      changed: ['title'],
    })
    expect(dataFor(event(['id']), { ...model, soft: true })).toEqual({ id: 3, soft: true })
    expect(dataFor(event(), updated)).toEqual({ id: 3 })
    // Not a model event: no model name, or metadata of the wrong type (sent as a custom payload).
    expect(isModelPayload({ table: 'posts', key: 3, record: {} })).toBe(false)
    expect(isModelPayload({ ...model, changed: 'title' })).toBe(false)
    expect(isModelPayload({ ...model, changed: [1] })).toBe(false)
    expect(isModelPayload({ ...model, soft: 'yes' })).toBe(false)
  })

  it('narrows a custom payload to its fields, or sends it as is', () => {
    expect(dataFor(event(['id']), { id: 1, secret: 'x' })).toEqual({ id: 1 })
    expect(dataFor(event(), { id: 1, extra: true })).toEqual({ id: 1, extra: true })
    expect(dataFor(event(['id']), [1, 2])).toEqual([1, 2])
  })

  it('builds the Standard Webhooks body and refuses what JSON would silently change', () => {
    const at = '2026-12-28T10:00:00.000Z'
    expect(
      JSON.parse(buildBody('invoice.paid', at, { id: 1, at: new Date(at), gone: undefined }, 1024)),
    ).toEqual({
      type: 'invoice.paid',
      timestamp: at,
      data: { id: 1, at },
    })
    const cyclic: Record<string, unknown> = {}
    cyclic['self'] = cyclic
    let deep: unknown = 1
    for (let i = 0; i < 40; i++) deep = [deep]
    const proto = JSON.parse('{"__proto__":{"admin":true}}') as unknown
    for (const bad of [
      { fn: () => 1 },
      { n: 1n },
      { n: Number.NaN },
      { d: new Date('nope') },
      { m: new Map() },
      cyclic,
      deep,
      proto,
      Symbol('x'),
    ])
      expect(() => buildBody('invoice.paid', at, bad, 1_000_000)).toThrow(WebhooksError)
    expect(() => buildBody('invoice.paid', at, { s: 'x'.repeat(2000) }, 1024)).toThrow(
      expect.objectContaining({ code: 'webhooks_payload_too_large' }),
    )
  })
})

describe('input', () => {
  const settings = resolveSettings({ events: { 'invoice.paid': {}, 'invoice.refunded': {} } })

  it('accepts a valid create body', () => {
    expect(
      checkCreate(
        { url: 'https://h.example.com/in', description: ' Billing ', events: ['invoice.paid'] },
        settings,
      ),
    ).toEqual({
      url: 'https://h.example.com/in',
      description: 'Billing',
      events: ['invoice.paid'],
    })
  })

  it('lists every issue at once and never echoes the value', () => {
    try {
      checkCreate(
        {
          url: 'http://localhost/x',
          description: 'a\u0000b',
          events: ['invoice.paid', 'invoice.paid', 'nope.event', 4],
          admin: true,
        },
        settings,
      )
      expect.unreachable()
    } catch (error) {
      const issues = (error as WebhooksError).issues
      expect(codes(issues)).toEqual(
        expect.arrayContaining([
          'unknown_key',
          'url_scheme_not_allowed',
          'url_host_not_allowed',
          'invalid_characters',
          'duplicate',
          'event_not_listed',
          'invalid_type',
        ]),
      )
      expect(JSON.stringify(issues)).not.toContain('localhost')
    }
  })

  it('refuses missing, empty and too many events', () => {
    const fails = (body: Record<string, unknown>) => {
      try {
        checkCreate({ url: 'https://h.example.com/in', ...body }, settings)
        return []
      } catch (error) {
        return codes((error as WebhooksError).issues)
      }
    }
    expect(fails({})).toEqual(['required'])
    expect(fails({ events: [] })).toEqual(['empty'])
    expect(fails({ events: 'invoice.paid' })).toEqual(['invalid_type'])
    expect(
      fails({ events: Array.from({ length: MAX_SUBSCRIPTIONS + 1 }, () => 'invoice.paid') }),
    ).toEqual(['too_many_events'])
    expect(fails({ events: ['invoice.paid'], description: 7 })).toEqual(['invalid_type'])
    expect(fails({ events: ['invoice.paid'], description: 'x'.repeat(300) })).toEqual(['too_long'])
    expect(fails({ events: ['webhook.ping'] })).toEqual(['event_not_listed'])
  })

  it('validates updates', () => {
    expect(checkUpdate({ enabled: false, events: ['invoice.refunded'] }, settings)).toEqual({
      enabled: false,
      events: ['invoice.refunded'],
    })
    expect(checkUpdate({ url: 'https://h2.example.com/in', description: '' }, settings)).toEqual({
      url: 'https://h2.example.com/in',
      description: '',
    })
    expect(() => checkUpdate({}, settings)).toThrow(
      expect.objectContaining({ code: 'webhooks_validation_failed' }),
    )
    expect(() => checkUpdate({ enabled: 'yes' }, settings)).toThrow(WebhooksError)
    expect(() => checkUpdate({ url: 'https://10.0.0.1/' }, settings)).toThrow(WebhooksError)
  })
})

describe('settings', () => {
  it('has safe defaults', () => {
    const settings = resolveSettings(undefined)
    expect(settings.path).toBe('/api/_webhooks')
    expect(settings.events).toEqual({})
    expect(settings.delivery).toMatchObject({
      timeoutMs: 15_000,
      maxAttempts: 10,
      maxPayloadBytes: 65_536,
      queue: 'webhooks',
    })
    expect(settings.endpoints).toMatchObject({
      maxPerTenant: 25,
      disableAfterFailures: 30,
      allowHttp: false,
      allowIpLiterals: false,
      allow: [],
    })
    expect(settings.secrets.overlapHours).toBe(24)
    expect(settings.delivery.backoff).toEqual(DEFAULT_BACKOFF)
  })

  it('resolves events and incoming sources', () => {
    const secret = generateSecret()
    const settings = resolveSettings({
      events: {
        'invoice.paid': { description: 'Paid', fields: ['id', 'id'], listen: false },
        'post.created': null,
      },
      incoming: { billing: { secrets: [secret], toleranceSeconds: 60 } },
      delivery: { backoff: [1, 2], connection: 'database', queue: 'hooks' },
      endpoints: { allow: ['10.20.0.0/16'] },
    })
    expect(settings.events['invoice.paid']).toEqual({
      name: 'invoice.paid',
      description: 'Paid',
      fields: ['id'],
      listen: false,
      permission: undefined,
      tenant: 'event',
    })
    expect(settings.events['post.created']?.listen).toBe(true)
    expect(settings.incoming['billing']).toEqual({
      secrets: [secret],
      toleranceSeconds: 60,
      maxBytes: 1_048_576,
    })
    expect(settings.delivery.connection).toBe('database')
  })

  it('refuses unknown keys and wrong values, naming the setting', () => {
    const bad: [unknown, string][] = [
      ['x', '(root)'],
      [{ event: {} }, 'event'],
      [{ events: [] }, 'events'],
      [{ events: { Invoice: {} } }, 'events.Invoice'],
      [{ events: { 'webhook.ping': {} } }, 'webhook.ping'],
      [{ events: { 'webhook_delivery.created': {} } }, 'webhook_delivery.created'],
      [{ events: { 'webhooks.endpoint.disabled': {} } }, 'webhooks.endpoint.disabled'],
      [{ events: { 'a.b': { fields: [] } } }, 'events.a.b.fields'],
      [{ events: { 'a.b': { fields: ['__proto__'] } } }, 'events.a.b.fields'],
      [{ events: { 'a.b': { description: 'x\ny' } } }, 'description'],
      [{ events: { 'a.b': { colour: 1 } } }, 'colour'],
      [{ events: { 'a.b': 'yes' } }, 'events.a.b'],
      [{ delivery: { timeoutMs: 10 } }, 'delivery.timeoutMs'],
      [{ delivery: { backoff: [0] } }, 'delivery.backoff'],
      [{ delivery: { queue: 'a b' } }, 'delivery.queue'],
      [{ delivery: 'x' }, 'delivery'],
      [{ endpoints: { allowHtp: true } }, 'endpoints.allowHtp'],
      [{ endpoints: { allowHttp: 'yes' } }, 'endpoints.allowHttp'],
      [{ endpoints: { allow: ['*'] } }, 'endpoints.allow'],
      [{ secrets: { overlapHours: 500 } }, 'secrets.overlapHours'],
      [{ path: 'api/x' }, 'path'],
      [{ path: '/api/webhooks' }, 'path'],
      [{ incoming: { Billing: {} } }, 'incoming.Billing'],
      [{ incoming: { billing: { secrets: [''] } } }, 'incoming.billing.secrets'],
      [{ incoming: { billing: 'x' } }, 'incoming.billing'],
      [{ incoming: [] }, 'incoming'],
      [
        { events: Object.fromEntries(Array.from({ length: 501 }, (_, i) => [`e${i}.x`, {}])) },
        'events',
      ],
    ]
    for (const [input, name] of bad)
      expect(() => resolveSettings(input), name).toThrow(
        expect.objectContaining({
          code: 'webhooks_invalid_config',
          message: expect.stringContaining(name),
        }),
      )
  })
})

describe('errors', () => {
  it('describes errors without their messages, and recognises framework shapes', () => {
    const tenant = Object.assign(new Error('x'), { name: 'TenantRequiredError' })
    expect(isTenantRequired(tenant)).toBe(true)
    expect(isTenantRequired(Object.assign(new Error('x'), { code: 'tenant_required' }))).toBe(true)
    expect(isTenantRequired('x')).toBe(false)
    expect(isUniqueViolation(Object.assign(new Error('x'), { code: '23505' }))).toBe(true)
    expect(isUniqueViolation(Object.assign(new Error('x'), { name: 'UniqueViolationError' }))).toBe(
      true,
    )
    expect(isUniqueViolation(new Error('x'))).toBe(false)
    expect(isUniqueViolation(null)).toBe(false)
    expect(errorFields(Object.assign(new Error('secret message'), { code: 'E_X' }))).toEqual({
      error: 'Error',
      code: 'E_X',
    })
    expect(errorFields(Object.assign(new Error('m'), { code: 'has spaces' }))).toEqual({
      error: 'Error',
    })
    expect(errorFields('x')).toEqual({ error: 'string' })
    expect(issue(['a'], 'mystery').message).toBe('The value is invalid.')
    const error = new WebhooksError('webhooks_conflict', {
      cause: new Error('c'),
      issues: Array.from({ length: 30 }, () => issue([], 'empty')),
    })
    expect(error.issues).toHaveLength(20)
    expect(error.status).toBe(409)
  })
})

describe('delivery.maxInFlightPerTenant', () => {
  it('defaults to unset (10 with tenancy, none without), accepts 0 to 1000, refuses the rest', () => {
    expect(resolveSettings(undefined).delivery.maxInFlightPerTenant).toBeUndefined()
    expect(
      resolveSettings({ delivery: { maxInFlightPerTenant: 10 } }).delivery.maxInFlightPerTenant,
    ).toBe(10)
    expect(
      resolveSettings({ delivery: { maxInFlightPerTenant: 0 } }).delivery.maxInFlightPerTenant,
    ).toBe(0)
    for (const bad of [-1, 1001, 2.5, '5'])
      expect(() => resolveSettings({ delivery: { maxInFlightPerTenant: bad } })).toThrow(
        expect.objectContaining({ code: 'webhooks_invalid_config' }),
      )
  })
})

describe('the problem and issue catalogs (RFC-0035 §8)', () => {
  it('answers each problem code with its documented status', () => {
    expect(
      Object.fromEntries(Object.entries(PROBLEMS).map(([code, p]) => [code, p.status])),
    ).toEqual({
      webhooks_invalid_config: 500,
      webhooks_not_installed: 500,
      webhooks_invalid_query: 400,
      webhooks_validation_failed: 422,
      webhooks_unauthenticated: 401,
      webhooks_forbidden: 403,
      webhooks_tenant_required: 403,
      webhooks_not_found: 404,
      webhooks_conflict: 409,
      webhooks_limit_reached: 409,
      webhooks_rate_limited: 429,
      webhooks_unknown_event: 500,
      webhooks_payload_too_large: 413,
      webhooks_signature_invalid: 401,
      webhooks_replayed: 409,
      webhooks_invalid_payload: 400,
      webhooks_unavailable: 503,
      webhooks_runs_failed: 500,
    })
    for (const [code, known] of Object.entries(PROBLEMS)) {
      expect(code).toMatch(/^webhooks_[a-z_]+$/)
      expect(new WebhooksError(code as keyof typeof PROBLEMS).status).toBe(known.status)
    }
  })

  it('has the documented issue codes, and none of the earlier names', () => {
    for (const code of [
      'unknown_key',
      'event_not_listed',
      'event_not_permitted',
      'url_scheme_not_allowed',
      'url_host_not_allowed',
      'url_port_not_allowed',
      'too_many_events',
      'too_long',
    ])
      expect(ISSUE_MESSAGES[code], code).toBeTypeOf('string')
    for (const old of ['insecure_url', 'internal_host', 'ip_literal', 'unknown_event', 'too_many'])
      expect(ISSUE_MESSAGES[old], old).toBeUndefined()
  })

  it('an internal name listed in endpoints.allow is accepted (A-22)', () => {
    // The acceptance setup: a local receiver on the Docker host.
    const local = {
      allowHttp: true,
      allowIpLiterals: false,
      ports: [443, 80, 4599],
      allow: ['host.docker.internal', '192.168.65.0/24'],
    }
    expect(urlIssues('http://host.docker.internal:4599/hook', local)).toEqual([])
    expect(
      urlIssues('https://hooks.svc.internal/in', { ...RULES, allow: ['*.svc.internal'] }),
    ).toEqual([])
    const reason = (url: string, allow: string[]) =>
      urlIssues(url, { ...RULES, allow }).map((i) => i.params?.['reason'])
    // Only what is listed: another internal name is still refused.
    expect(reason('https://other.internal/in', ['host.docker.internal'])).toEqual(['internal_name'])
    // An empty label is never allowed, listed or not.
    expect(reason('https://a..svc.internal/in', ['*.svc.internal'])).toEqual(['internal_name'])
  })

  it('tells why a host is refused in params.reason, without echoing it', () => {
    const rules = RULES
    const reasons = (url: string) =>
      urlIssues(url, { ...rules, appHost: 'app.example.com' }).map((i) => [
        i.code,
        i.params?.['reason'],
      ])
    expect(reasons('https://10.0.0.1/in')).toEqual([['url_host_not_allowed', 'ip_literal']])
    expect(reasons('https://printer.local/in')).toEqual([['url_host_not_allowed', 'internal_name']])
    expect(reasons('https://app.example.com/in')).toEqual([
      ['url_host_not_allowed', 'refused_address'],
    ])
    const literals = { ...rules, allowIpLiterals: true }
    expect(urlIssues('https://168.63.129.16/x', literals).map((i) => i.params?.['reason'])).toEqual(
      ['refused_address'],
    )
    expect(JSON.stringify(urlIssues('https://printer.local/in', rules))).not.toContain('printer')
  })
})

describe('public ids', () => {
  it('accepts only UUIDs, lower-cased', () => {
    expect(publicId('0193B2A4-C0DE-7000-8000-00000000000A')).toBe(
      '0193b2a4-c0de-7000-8000-00000000000a',
    )
    for (const bad of [
      '1',
      '',
      ' 0193b2a4-c0de-7000-8000-00000000000a',
      '0193b2a4c0de70008000000000000000',
      7,
      null,
    ])
      expect(publicId(bad), String(bad)).toBeUndefined()
  })
})

describe('screen and retention settings (RFC-0035 §9, §10)', () => {
  it('has the documented defaults', () => {
    const settings = resolveSettings({})
    expect(settings.uiPath).toBe('/webhooks')
    expect(settings.permissions.view).toBe('webhooks.view')
    expect(settings.retentionDays).toBe(30)
    expect(settings.payloadRetentionDays).toBe(7)
    expect(settings.delivery.maxResponseBytes).toBe(1_048_576)
    // A shorter retention caps the payload default.
    expect(resolveSettings({ retentionDays: 3 }).payloadRetentionDays).toBe(3)
  })

  it('accepts a configured uiPath and view permission', () => {
    const settings = resolveSettings({
      uiPath: '/settings/webhooks',
      permissions: { view: 'integrations.view' },
      payloadRetentionDays: 30,
    })
    expect(settings.uiPath).toBe('/settings/webhooks')
    expect(settings.permissions.view).toBe('integrations.view')
    expect(settings.payloadRetentionDays).toBe(30)
  })

  it('refuses bad values, naming the setting', () => {
    for (const [input, name] of [
      [{ uiPath: 'webhooks' }, 'uiPath'],
      [{ uiPath: '/Webhooks' }, 'uiPath'],
      [{ uiPath: '/a/../b' }, 'uiPath'],
      [{ uiPath: '/a/b/c/d/e' }, 'uiPath'],
      [{ uiPath: 7 }, 'uiPath'],
      [{ permissions: { view: '*' } }, 'permissions.view'],
      [{ permissions: { view: 'view' } }, 'permissions.view'],
      [{ permissions: { manage: 'webhooks.manage' } }, 'permissions.manage'],
      [{ permissions: [] }, 'permissions'],
      [{ payloadRetentionDays: 0 }, 'payloadRetentionDays'],
      [{ retentionDays: 10, payloadRetentionDays: 11 }, 'payloadRetentionDays'],
      [{ payloadRetentionDays: 1.5 }, 'payloadRetentionDays'],
    ] as const) {
      expect(() => resolveSettings(input), JSON.stringify(input)).toThrow(name)
    }
  })
})
