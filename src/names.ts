/**
 * Names and patterns shared across the package: the tables, event names, message ids and the
 * stable names that travel in job payloads.
 *
 * Every pattern here is deliberately narrow: event names and message ids end up in HTTP headers
 * and log lines, so they can never carry spaces, control characters or anything a header parser
 * would split on.
 *
 * @module
 */
import { createHash } from 'node:crypto'

/** The endpoints table (one row per registered receiver URL, per tenant). */
export const ENDPOINTS_TABLE = 'webhook_endpoints'

/** The deliveries table (one row per message and endpoint). */
export const DELIVERIES_TABLE = 'webhook_deliveries'

/** The attempts table (one row per HTTP attempt of a delivery). */
export const ATTEMPTS_TABLE = 'webhook_attempts'

/** The incoming replay-protection table (one row per received message id and source). */
export const RECEIPTS_TABLE = 'webhook_receipts'

/**
 * The global list of tenants that have registered an endpoint, so `webhooks:retry` and
 * `webhooks:prune` can visit every tenant without a framework tenant directory.
 */
export const TENANTS_TABLE = 'webhook_tenants'

/**
 * A unique index of the package's tables, by the name the migration gives it.
 *
 * The names are explicit (not the schema builder's convention, which includes the tenant column's
 * name) so a race on one index can be recognised by name on PostgreSQL and MySQL, and by its
 * columns on SQLite (whose message names columns, not the index): see `isUniqueViolationOn`.
 *
 * @example
 * isUniqueViolationOn(error, ENDPOINT_SLOT_INDEX, 'tenant_id')
 */
export interface UniqueIndex {
  readonly table: string
  readonly name: string
  /** The index's columns, without the tenant column a tenancy app puts first. */
  readonly columns: readonly string[]
}

/** `(tenant, slot)` on the endpoints: the endpoint cap under concurrent creates (RFC-0035 §6.7). */
export const ENDPOINT_SLOT_INDEX: UniqueIndex = Object.freeze({
  table: 'webhook_endpoints',
  name: 'webhook_endpoints_slot_unique',
  columns: Object.freeze(['slot']),
})

/** `(tenant, uuid)` on the endpoints: the endpoint's public id. */
export const ENDPOINT_UUID_INDEX: UniqueIndex = Object.freeze({
  table: 'webhook_endpoints',
  name: 'webhook_endpoints_uuid_unique',
  columns: Object.freeze(['uuid']),
})

/** `(tenant, uuid)` on the deliveries: the delivery's public id. */
export const DELIVERY_UUID_INDEX: UniqueIndex = Object.freeze({
  table: 'webhook_deliveries',
  name: 'webhook_deliveries_uuid_unique',
  columns: Object.freeze(['uuid']),
})

/** `(tenant, endpoint_id, message_id)`: one delivery per message and endpoint. */
export const DELIVERY_MESSAGE_INDEX: UniqueIndex = Object.freeze({
  table: 'webhook_deliveries',
  name: 'webhook_deliveries_message_unique',
  columns: Object.freeze(['endpoint_id', 'message_id']),
})

/** `(tenant, delivery_id, attempt)`: one row per attempt number. */
export const ATTEMPT_NUMBER_INDEX: UniqueIndex = Object.freeze({
  table: 'webhook_attempts',
  name: 'webhook_attempts_attempt_unique',
  columns: Object.freeze(['delivery_id', 'attempt']),
})

/** `(source, message_id)` on the incoming receipts: replay protection. */
export const RECEIPT_INDEX: UniqueIndex = Object.freeze({
  table: 'webhook_receipts',
  name: 'webhook_receipts_message_unique',
  columns: Object.freeze(['source', 'message_id']),
})

/** `tenant_key` on the tenant list. */
export const TENANT_KEY_INDEX: UniqueIndex = Object.freeze({
  table: 'webhook_tenants',
  name: 'webhook_tenants_key_unique',
  columns: Object.freeze(['tenant_key']),
})

/** The queue job name (stable: it travels in job payloads). */
export const DELIVER_JOB = 'webhooks.deliver'

/** The event the admin API's ping sends; always available, never listed in the catalogue. */
export const PING_EVENT = 'webhook.ping'

/** The domain event emitted when an endpoint is disabled. */
export const ENDPOINT_DISABLED_EVENT = 'webhooks.endpoint.disabled'

/**
 * An event name: two to four lowercase dot-separated words (`invoice.paid`, `post.created`,
 * `billing.invoice.paid`), at most 128 characters.
 *
 * @example
 * EVENT_NAME.test('invoice.paid') // true
 */
export const EVENT_NAME: RegExp = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*){1,3}$/

/** The longest event name accepted. */
export const MAX_EVENT_NAME = 128

/**
 * Is `value` a valid event name?
 *
 * @example
 * isEventName('invoice.paid') // true
 * isEventName('Invoice Paid') // false
 */
export function isEventName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_EVENT_NAME && EVENT_NAME.test(value)
}

/**
 * A message id this package generates: `msg_` and 32 lowercase hex digits (a UUIDv7 without
 * dashes).
 *
 * @example
 * MESSAGE_ID.test('msg_0193b2a4c0de7000800000000000000a') // true
 */
export const MESSAGE_ID: RegExp = /^msg_[0-9a-f]{32}$/

/**
 * A UUID in its canonical 8-4-4-4-12 form, any version, either case: the shape of tenant ids
 * (ADR-0007 rule 5) and of the event ids the framework generates.
 *
 * @example
 * UUID.test('0193b2a4-c0de-7000-8000-00000000000a') // true
 */
export const UUID: RegExp = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Is `value` a tenant id (a UUID)? Checked before every `runWithTenant` the package makes with an
 * id it did not get from the framework (a job payload, a `send()` option, the tenant list), so a
 * malformed id is refused here, never deep inside the database.
 *
 * @example
 * isTenantId('0193b2a4-c0de-7000-8000-00000000000a') // true
 * isTenantId('acme') // false
 */
export function isTenantId(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value)
}

/**
 * The public id in a URL, a query parameter or a cursor (RFC-0035 §4, §8): a UUID, lower-cased
 * (the package stores them lower-case), or `undefined` for anything else. Endpoints and
 * deliveries are only ever addressed by this id, never by their auto-increment one, so the API
 * never shows how many rows a team (or the whole app) has.
 *
 * @example
 * publicId('0193B2A4-C0DE-7000-8000-00000000000A') // '0193b2a4-c0de-7000-8000-00000000000a'
 * publicId('42') // undefined
 */
export function publicId(value: unknown): string | undefined {
  return typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : undefined
}

/**
 * The message id for an idempotency key (RFC-0035 §3): `msg_` + the key's hex digits when it is
 * a UUID, else `msg_` + the first 32 hex digits of its SHA-256. Stable: the same key gives the
 * same id, so a redelivered event (or an app's own retry of `send()` with the same
 * `idempotencyKey`) is recognised by the unique `(endpoint_id, message_id)` index.
 *
 * @example
 * messageIdFor('0193b2a4-c0de-7000-8000-00000000000a') // 'msg_0193b2a4c0de7000800000000000000a'
 * messageIdFor('invoice-paid:7') // 'msg_' + 32 hex digits of its SHA-256
 */
export function messageIdFor(key: string): string {
  if (UUID.test(key)) return `msg_${key.toLowerCase().replaceAll('-', '')}`
  return `msg_${createHash('sha256').update(key).digest('hex').slice(0, 32)}`
}

/** A source name for incoming webhooks (`billing`, `github`): lowercase, digits, `_` and `-`. */
export const SOURCE_NAME: RegExp = /^[a-z][a-z0-9_-]{0,63}$/

/** A tenant column name in the installer stubs. */
export const COLUMN_NAME: RegExp = /^[a-z][a-z0-9_]{0,62}$/

/**
 * Is `name` an event this package's own writes or its own domain event would raise? Those are
 * refused in the catalogue: a delivery row created by a `webhook_delivery.created` webhook would
 * create another delivery, without end.
 *
 * @example
 * isOwnEvent('webhook_delivery.created') // true
 */
export function isOwnEvent(name: string): boolean {
  const first = name.split('.')[0] ?? ''
  return first === 'webhooks' || first.startsWith('webhook_')
}

/**
 * Does `value` contain a control character (C0, DEL or C1), or with `space` also a space? Written
 * as a loop over code points rather than a regular expression with control characters in it.
 *
 * @example
 * hasControlCharacters('a\nb') // true
 */
export function hasControlCharacters(value: string, space = false): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || (space && code === 0x20)) return true
  }
  return false
}
