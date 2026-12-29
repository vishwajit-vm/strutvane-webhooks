/**
 * `config/webhooks.ts`, validated once at boot.
 *
 * Unknown keys are refused (a typo such as `event` for `events` must not silently send nothing, or
 * `allowHtp` silently keep a guard off), and so is every value outside its documented shape: a
 * wrong webhooks setup is a boot error that names the setting, never a quiet hole.
 *
 * @module
 */
import type { Permission } from '@strutvane/framework/contracts'
import { configError } from './errors.ts'
import {
  EVENT_NAME,
  hasControlCharacters,
  isEventName,
  isOwnEvent,
  PING_EVENT,
  SOURCE_NAME,
} from './names.ts'
import { isSecret } from './signature.ts'
import { defaultPorts } from './url.ts'

/** The config key (`config/webhooks.ts`). */
export const CONFIG_KEY = 'webhooks'

/** The default API path. Its last segment starts with `_` so it never meets a resource route. */
export const DEFAULT_PATH = '/api/_webhooks'

/**
 * The default retry delays in seconds: the Standard Webhooks specification's example schedule
 * (5 s, 5 min, 30 min, 2 h, 5 h, 10 h, 14 h, 20 h, 24 h), about three days in total.
 */
export const DEFAULT_BACKOFF: readonly number[] = Object.freeze([
  5, 300, 1800, 7200, 18000, 36000, 50400, 72000, 86400,
])

/**
 * Where a bridged custom event's tenant comes from (RFC-0035 §3):
 * - `'event'` (default): only the event's own `tenantId`; an event without one is not delivered
 *   in a tenancy app;
 * - `'context'`: the event's `tenantId`, else the tenant the emitting code runs in (`bus.emit`
 *   doesn't copy it onto the event, gap 11).
 *
 * @example
 * const from: EventTenantSource = 'context'
 */
export type EventTenantSource = 'event' | 'context'

/**
 * One event of the catalogue, resolved.
 *
 * @example
 * const paid: EventSettings = { name: 'invoice.paid', description: 'An invoice was paid', fields: undefined, listen: true, permission: undefined, tenant: 'event' }
 */
export interface EventSettings {
  readonly name: string
  readonly description: string
  /** Top-level payload keys (or a model event's record keys) that go out; `undefined`: see RFC §3. */
  readonly fields: readonly string[] | undefined
  /** Subscribe to this name on the app's event bus. */
  readonly listen: boolean
  /**
   * The permission an actor needs to subscribe an endpoint to this event
   * (`PermissionProvider.can(actor, permission)`), and to see it in `GET /events`. A subscription
   * is a standing, tenant-wide export of every listed field of every row the event carries, so
   * name one for any event whose data some members may not read. With a permission and no
   * `PermissionProvider` bound, nobody can subscribe to the event (fail closed).
   */
  readonly permission: Permission | undefined
  /** Where a bridged custom event's tenant comes from ({@link EventTenantSource}). */
  readonly tenant: EventTenantSource
}

/**
 * One incoming source, resolved.
 *
 * @example
 * const billing: IncomingSettings = { secrets: ['whsec_…'], toleranceSeconds: 300, maxBytes: 1_048_576 }
 */
export interface IncomingSettings {
  readonly secrets: readonly string[]
  readonly toleranceSeconds: number
  readonly maxBytes: number
}

/**
 * The resolved settings.
 *
 * @example
 * resolveSettings({ events: { 'invoice.paid': {} } }).delivery.maxAttempts // 10
 */
export interface WebhooksSettings {
  readonly events: Readonly<Record<string, EventSettings>>
  readonly path: string
  readonly routes: boolean
  /**
   * Where the admin screens live in the UI (default {@link DEFAULT_UI_PATH}): the endpoints at
   * `uiPath`, the delivery log at `uiPath/deliveries`. Configurable because RFC-0016 §3.4 stops
   * the boot when a screen path meets a resource's UI path (an app with a `webhooks` resource).
   */
  readonly uiPath: string
  /** The permissions the screens need (RFC-0016: a tenant screen needs one). */
  readonly permissions: {
    /** Default {@link DEFAULT_VIEW_PERMISSION}. */
    readonly view: Permission
  }
  readonly delivery: {
    readonly timeoutMs: number
    readonly maxAttempts: number
    readonly backoff: readonly number[]
    readonly maxPayloadBytes: number
    readonly maxResponseBytes: number
    /** The queue connection (`undefined`: the app's default connection). */
    readonly connection: string | undefined
    /** The queue the delivery jobs go to (default {@link DEFAULT_QUEUE}). */
    readonly queue: string
    /**
     * The most attempts one tenant (the whole app without tenancy) may have in flight at once;
     * 0 for no limit, `undefined` for the default ({@link DEFAULT_MAX_IN_FLIGHT} with tenancy,
     * no limit without: one app-wide cap would let one slow endpoint hold every slot). A delivery over it is deferred, never dropped, so one team's slow
     * receivers can't hold every queue worker.
     */
    readonly maxInFlightPerTenant: number | undefined
  }
  readonly endpoints: {
    readonly maxPerTenant: number
    /**
     * Failed attempts in a row before an endpoint is disabled, together with
     * {@link WebhooksSettings.endpoints.disableAfterHours} (RFC-0035 §6.4).
     */
    readonly disableAfterFailures: number
    /**
     * Hours since the endpoint's last success (or its registration) that must have passed too,
     * so a minute of downtime at a busy endpoint never disables it (default 24, 1 to 720).
     */
    readonly disableAfterHours: number
    /** `http:` endpoints allowed (development; a boot warning outside `local`). */
    readonly allowHttp: boolean
    readonly allowIpLiterals: boolean
    readonly allow: readonly string[]
    /**
     * The only ports deliveries connect to: checked when a URL is saved and before every attempt
     * (default `[443]`, plus 80 with `allowHttp`).
     */
    readonly ports: readonly number[]
    /**
     * The host of the app's own `APP_URL` (lower case, no trailing dot), refused as an endpoint
     * host unless `allow` lists it. Not a `config/webhooks.ts` key: the provider passes
     * `app.url` in ({@link SettingsContext}).
     */
    readonly appHost: string | undefined
  }
  readonly secrets: { readonly overlapHours: number }
  /** Days a finished delivery (and its attempts) is kept (default 30, 1 to 3,650). */
  readonly retentionDays: number
  /**
   * Days a finished delivery keeps its payload, before `webhooks:prune` nulls it (default 7, 1 to
   * `retentionDays`): the signed body may hold customer data, the log row is still useful without
   * it. A delivery without its payload can't be retried.
   */
  readonly payloadRetentionDays: number
  readonly incoming: Readonly<Record<string, IncomingSettings>>
}

const KNOWN_KEYS = [
  'events',
  'path',
  'routes',
  'uiPath',
  'permissions',
  'delivery',
  'endpoints',
  'secrets',
  'retentionDays',
  'payloadRetentionDays',
  'incoming',
] as const
const EVENT_KEYS = ['description', 'fields', 'listen', 'permission', 'tenant'] as const
const DELIVERY_KEYS = [
  'timeoutMs',
  'maxAttempts',
  'backoff',
  'maxPayloadBytes',
  'maxResponseBytes',
  'connection',
  'queue',
  'maxInFlightPerTenant',
] as const
const ENDPOINT_KEYS = [
  'maxPerTenant',
  'disableAfterFailures',
  'disableAfterHours',
  'allowHttp',
  'allowIpLiterals',
  'allow',
  'ports',
] as const
const INCOMING_KEYS = ['secrets', 'toleranceSeconds', 'maxBytes'] as const
const FIELD = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
const QUEUE_NAME = /^[A-Za-z0-9_.-]{1,64}$/
const ALLOW_ENTRY = /^[A-Za-z0-9*.:/_-]{1,255}$/
/** A permission name such as `post.viewAny` or `invoices.export` (never the wildcard `*`). */
const PERMISSION = /^[A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z][A-Za-z0-9_-]*)+$/

/** The default `delivery.queue`: webhook jobs get their own queue, so slow receivers hold only webhook workers. */
export const DEFAULT_QUEUE = 'webhooks'

/** The default per-tenant cap on attempts in flight with tenancy (`delivery.maxInFlightPerTenant`). */
export const DEFAULT_MAX_IN_FLIGHT = 10

/** The default `uiPath`: where the admin screens live in the UI. */
export const DEFAULT_UI_PATH = '/webhooks'

/** The default `permissions.view`: the permission the admin screens need. */
export const DEFAULT_VIEW_PERMISSION = 'webhooks.view'

/** The default `payloadRetentionDays`. */
export const DEFAULT_PAYLOAD_RETENTION_DAYS = 7

/** The default `delivery.maxResponseBytes` (1 MiB). */
export const DEFAULT_MAX_RESPONSE_BYTES = 1_048_576

/**
 * What the settings need from the app besides `config/webhooks.ts`.
 *
 * @example
 * resolveSettings(config, { appUrl: 'https://app.example.com' })
 */
export interface SettingsContext {
  /** The app's `APP_URL` (`config/app.ts` `url`); its host is refused as an endpoint host. */
  readonly appUrl?: string | undefined
}

/** The largest catalogue accepted. */
export const MAX_EVENTS = 500

/**
 * Validate `config/webhooks.ts` (or nothing: every value has a default).
 *
 * @throws WebhooksError `webhooks_invalid_config`, naming the setting
 * @example
 * resolveSettings({ events: { 'invoice.paid': { description: 'An invoice was paid' } } })
 */
export function resolveSettings(input: unknown, context: SettingsContext = {}): WebhooksSettings {
  const raw = input ?? {}
  if (!isPlainObject(raw)) throw configError('(root)', 'an object')
  known(raw, KNOWN_KEYS, '')
  const delivery = section(raw['delivery'], 'delivery', DELIVERY_KEYS)
  const endpoints = section(raw['endpoints'], 'endpoints', ENDPOINT_KEYS)
  const secrets = section(raw['secrets'], 'secrets', ['overlapHours'] as const)
  const permissions = section(raw['permissions'], 'permissions', ['view'] as const)
  const allowHttp = bool(endpoints['allowHttp'], 'endpoints.allowHttp', false)
  const retentionDays = int(raw['retentionDays'], 'retentionDays', 1, 3650, 30)
  return Object.freeze({
    events: events(raw['events']),
    path: path(raw['path']),
    routes: bool(raw['routes'], 'routes', true),
    uiPath: uiPath(raw['uiPath']),
    permissions: Object.freeze({
      view:
        permission(permissions['view'], 'permissions.view') ??
        (DEFAULT_VIEW_PERMISSION as Permission),
    }),
    delivery: Object.freeze({
      timeoutMs: int(delivery['timeoutMs'], 'delivery.timeoutMs', 1000, 60_000, 15_000),
      maxAttempts: int(delivery['maxAttempts'], 'delivery.maxAttempts', 1, 50, 10),
      backoff: backoff(delivery['backoff']),
      maxPayloadBytes: int(
        delivery['maxPayloadBytes'],
        'delivery.maxPayloadBytes',
        1024,
        1_048_576,
        65_536,
      ),
      maxResponseBytes: int(
        delivery['maxResponseBytes'],
        'delivery.maxResponseBytes',
        1024,
        4_194_304,
        DEFAULT_MAX_RESPONSE_BYTES,
      ),
      connection: optionalName(delivery['connection'], 'delivery.connection'),
      queue: optionalName(delivery['queue'], 'delivery.queue') ?? DEFAULT_QUEUE,
      maxInFlightPerTenant:
        delivery['maxInFlightPerTenant'] === undefined
          ? undefined
          : int(
              delivery['maxInFlightPerTenant'],
              'delivery.maxInFlightPerTenant',
              0,
              1000,
              DEFAULT_MAX_IN_FLIGHT,
            ),
    }),
    endpoints: Object.freeze({
      maxPerTenant: int(endpoints['maxPerTenant'], 'endpoints.maxPerTenant', 1, 1000, 25),
      disableAfterFailures: int(
        endpoints['disableAfterFailures'],
        'endpoints.disableAfterFailures',
        1,
        1000,
        30,
      ),
      disableAfterHours: int(
        endpoints['disableAfterHours'],
        'endpoints.disableAfterHours',
        1,
        720,
        24,
      ),
      allowHttp,
      allowIpLiterals: bool(endpoints['allowIpLiterals'], 'endpoints.allowIpLiterals', false),
      allow: allowList(endpoints['allow']),
      ports: ports(endpoints['ports'], allowHttp),
      appHost: hostOf(context.appUrl),
    }),
    secrets: Object.freeze({
      overlapHours: int(secrets['overlapHours'], 'secrets.overlapHours', 0, 168, 24),
    }),
    retentionDays,
    payloadRetentionDays: int(
      raw['payloadRetentionDays'],
      'payloadRetentionDays',
      1,
      retentionDays,
      Math.min(DEFAULT_PAYLOAD_RETENTION_DAYS, retentionDays),
    ),
    incoming: incoming(raw['incoming']),
  })
}

function events(raw: unknown): Readonly<Record<string, EventSettings>> {
  if (raw === undefined) return Object.freeze({})
  if (!isPlainObject(raw))
    throw configError('events', "an object of event names, such as { 'invoice.paid': {} }")
  const entries = Object.entries(raw)
  if (entries.length > MAX_EVENTS) throw configError('events', `at most ${MAX_EVENTS} events`)
  const out: Record<string, EventSettings> = Object.create(null) as Record<string, EventSettings>
  for (const [name, value] of entries) {
    const where = `events.${name.slice(0, 64)}`
    if (!isEventName(name))
      throw configError(where, `named like invoice.paid (${EVENT_NAME.source}, ≤ 128 characters)`)
    if (name === PING_EVENT) throw configError(where, 'another name (webhook.ping is built in)')
    if (isOwnEvent(name))
      throw configError(
        where,
        'an event of your app (webhook_* and webhooks.* are raised by this package and would loop)',
      )
    const entry = value ?? {}
    if (!isPlainObject(entry))
      throw configError(where, "an object, such as {} or { fields: ['id'] }")
    known(entry, EVENT_KEYS, `${where}.`)
    const description = entry['description'] ?? ''
    if (
      typeof description !== 'string' ||
      description.length > 200 ||
      hasControlCharacters(description)
    )
      throw configError(`${where}.description`, 'plain text of at most 200 characters')
    const fields = entry['fields']
    if (
      fields !== undefined &&
      (!Array.isArray(fields) ||
        fields.length === 0 ||
        fields.length > 100 ||
        !fields.every(
          (field) => typeof field === 'string' && FIELD.test(field) && !isProtoKey(field),
        ))
    )
      throw configError(`${where}.fields`, 'a non-empty list of at most 100 field names')
    out[name] = Object.freeze({
      name,
      description,
      fields: fields === undefined ? undefined : Object.freeze([...new Set(fields as string[])]),
      listen: bool(entry['listen'], `${where}.listen`, true),
      permission: permission(entry['permission'], `${where}.permission`),
      tenant: tenantSource(entry['tenant'], `${where}.tenant`),
    })
  }
  return Object.freeze(out)
}

function permission(raw: unknown, where: string): Permission | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string' || raw.length > 128 || !PERMISSION.test(raw))
    throw configError(where, 'a permission name such as invoices.export (never *)')
  return raw as Permission
}

function tenantSource(raw: unknown, where: string): EventTenantSource {
  if (raw === undefined) return 'event'
  if (raw !== 'event' && raw !== 'context') throw configError(where, "'event' or 'context'")
  return raw
}

function incoming(raw: unknown): Readonly<Record<string, IncomingSettings>> {
  if (raw === undefined) return Object.freeze({})
  if (!isPlainObject(raw))
    throw configError('incoming', 'an object of sources, such as { billing: { secrets: [...] } }')
  const out: Record<string, IncomingSettings> = Object.create(null) as Record<
    string,
    IncomingSettings
  >
  for (const [name, value] of Object.entries(raw)) {
    const where = `incoming.${name.slice(0, 64)}`
    if (!SOURCE_NAME.test(name))
      throw configError(where, 'named with lowercase letters, digits, _ and -')
    if (!isPlainObject(value)) throw configError(where, 'an object with secrets')
    known(value, INCOMING_KEYS, `${where}.`)
    out[name] = Object.freeze({
      secrets: incomingSecrets(value['secrets'], `${where}.secrets`),
      toleranceSeconds: int(value['toleranceSeconds'], `${where}.toleranceSeconds`, 1, 3600, 300),
      maxBytes: int(value['maxBytes'], `${where}.maxBytes`, 1024, 10_485_760, 1_048_576),
    })
  }
  return Object.freeze(out)
}

/**
 * Check a list of incoming secrets (`whsec_` + base64 of 24–64 bytes, 1 to 5 of them). An empty
 * value (an unset `.env` key) is refused: a source without a secret would accept nothing, and
 * saying so at boot beats every request failing.
 *
 * @throws WebhooksError `webhooks_invalid_config`
 * @example
 * incomingSecrets(['whsec_…'], 'incoming.billing.secrets')
 */
export function incomingSecrets(raw: unknown, where: string): readonly string[] {
  if (
    !Array.isArray(raw) ||
    raw.length === 0 ||
    raw.length > 5 ||
    !raw.every((secret) => isSecret(secret))
  )
    throw configError(
      where,
      '1 to 5 secrets, each whsec_ + base64 of 24 to 64 bytes (is the .env key set?)',
    )
  return Object.freeze([...(raw as string[])])
}

function backoff(raw: unknown): readonly number[] {
  if (raw === undefined) return DEFAULT_BACKOFF
  if (
    !Array.isArray(raw) ||
    raw.length === 0 ||
    raw.length > 20 ||
    !raw.every(
      (value) =>
        typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 604_800,
    )
  )
    throw configError('delivery.backoff', '1 to 20 whole numbers of seconds, each from 1 to 604800')
  return Object.freeze([...(raw as number[])])
}

function allowList(raw: unknown): readonly string[] {
  if (raw === undefined) return Object.freeze([])
  if (
    !Array.isArray(raw) ||
    raw.length > 50 ||
    !raw.every((value) => typeof value === 'string' && ALLOW_ENTRY.test(value) && narrow(value))
  )
    throw configError(
      'endpoints.allow',
      'a list of at most 50 CIDR ranges or host names (a wildcard covers at least two labels, such as *.hooks.example.com; never "*" or *.com)',
    )
  return Object.freeze([...(raw as string[])])
}

/**
 * Is an allow entry narrow enough? Every team's endpoints can reach what is listed, so a wildcard
 * must keep at least two labels (`*.hooks.example.com`), never a whole top-level domain (`*.com`)
 * or everything (`*`).
 */
function narrow(entry: string): boolean {
  if (!entry.includes('*')) return true
  if (!entry.startsWith('*.') || entry.indexOf('*', 1) !== -1) return false
  return (
    entry
      .slice(2)
      .split('.')
      .filter((label) => label !== '').length >= 2
  )
}

function ports(raw: unknown, allowHttp: boolean): readonly number[] {
  if (raw === undefined) return Object.freeze([...defaultPorts(allowHttp)])
  if (
    !Array.isArray(raw) ||
    raw.length === 0 ||
    raw.length > 20 ||
    !raw.every(
      (value) =>
        typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65_535,
    )
  )
    throw configError(
      'endpoints.ports',
      'a list of 1 to 20 port numbers, each from 1 to 65535, such as [443]',
    )
  return Object.freeze([...new Set(raw as number[])])
}

/** The host of `APP_URL`, as the URL checks compare hosts; `undefined` when unset or unusable. */
function hostOf(appUrl: string | undefined): string | undefined {
  if (appUrl === undefined || !URL.canParse(appUrl)) return undefined
  const host = new URL(appUrl).hostname.toLowerCase().replace(/\.$/, '')
  return host === '' ? undefined : host
}

function path(raw: unknown): string {
  if (raw === undefined) return DEFAULT_PATH
  if (typeof raw !== 'string' || !/^(?:\/[A-Za-z0-9_-]{1,50}){1,5}$/.test(raw))
    throw configError(
      'path',
      `a path such as ${DEFAULT_PATH} (segments of letters, digits, _ and -)`,
    )
  if (!(raw.split('/').at(-1) ?? '').startsWith('_'))
    throw configError(
      'path',
      `a path whose last segment starts with _ (such as ${DEFAULT_PATH}), so it never shadows a resource route`,
    )
  return raw
}

function uiPath(raw: unknown): string {
  if (raw === undefined) return DEFAULT_UI_PATH
  if (typeof raw !== 'string' || !/^(?:\/[a-z0-9][a-z0-9_-]{0,49}){1,4}$/.test(raw))
    throw configError(
      'uiPath',
      `a UI path such as ${DEFAULT_UI_PATH} (1 to 4 lowercase segments of letters, digits, _ and -)`,
    )
  return raw
}

function section<const K extends readonly string[]>(
  raw: unknown,
  name: string,
  keys: K,
): Readonly<Record<string, unknown>> {
  if (raw === undefined) return {}
  if (!isPlainObject(raw)) throw configError(name, 'an object')
  known(raw, keys, `${name}.`)
  return raw
}

function known(
  raw: Readonly<Record<string, unknown>>,
  keys: readonly string[],
  prefix: string,
): void {
  for (const key of Object.keys(raw))
    if (!keys.includes(key))
      throw configError(
        `${prefix}${key.slice(0, 64)}`,
        `one of the known settings (${keys.join(', ')})`,
      )
}

function int(raw: unknown, name: string, min: number, max: number, fallback: number): number {
  if (raw === undefined) return fallback
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < min || raw > max)
    throw configError(name, `a whole number from ${min} to ${max}`)
  return raw
}

function bool(raw: unknown, name: string, fallback: boolean): boolean {
  if (raw === undefined) return fallback
  if (typeof raw !== 'boolean') throw configError(name, 'true or false')
  return raw
}

function optionalName(raw: unknown, name: string): string | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string' || !QUEUE_NAME.test(raw))
    throw configError(name, 'a name of letters, digits, _, . and -')
  return raw
}

function isProtoKey(key: string): boolean {
  return key === '__proto__' || key === 'constructor' || key === 'prototype'
}

/**
 * Is `value` a plain object (not an array, class instance or null)?
 *
 * @example
 * isPlainObject({}) // true
 */
export function isPlainObject(value: unknown): value is Readonly<Record<string, unknown>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}
