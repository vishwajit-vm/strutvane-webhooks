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
 * The message id for an event id: `msg_` + the UUID's hex digits (an id that is not a UUID is
 * hashed with SHA-256 to the same shape). Stable: the same event gives the same id, so a
 * redelivered event is recognised by the unique `(endpoint_id, message_id)` index.
 *
 * @example
 * messageIdFor('0193b2a4-c0de-7000-8000-00000000000a') // 'msg_0193b2a4c0de7000800000000000000a'
 */
export function messageIdFor(eventId: string): string {
  const hex = eventId.toLowerCase().replaceAll('-', '')
  if (/^[0-9a-f]{32}$/.test(hex)) return `msg_${hex}`
  return `msg_${createHash('sha256').update(eventId).digest('hex').slice(0, 32)}`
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
