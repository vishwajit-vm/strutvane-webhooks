/**
 * What goes out: the Standard Webhooks body `{ type, timestamp, data }`, built once per event and
 * signed byte for byte as stored.
 *
 * **Only what the catalogue lists leaves the app** (RFC-0035 §3). A framework model event carries
 * the whole record (`{ table, model, key, record, changed?, soft? }`), every column included;
 * sending it as is would leak any column added later (a password hash, an internal note). So for a
 * model event only the listed `fields` of its record go out (with `changed` narrowed to those
 * fields, and `soft`), and without `fields` only its id. A custom event's payload is the app's own
 * choice: it goes out as is, or narrowed to `fields` when listed.
 *
 * @module
 */
import { WebhooksError } from './errors.ts'
import type { EventSettings } from './settings.ts'
import { isPlainObject } from './settings.ts'

/** The deepest payload accepted (nesting levels). */
export const MAX_DEPTH = 32

/**
 * A model event's payload as the framework emits it (`ModelEventPayload` from
 * `@strutvane/framework/database`), checked here, never trusted blindly.
 *
 * @example
 * const created: ModelPayload = { table: 'posts', model: 'Post', key: 1, record: { id: 1 } }
 */
export interface ModelPayload {
  readonly table: string
  readonly model: string
  readonly key: unknown
  readonly record: Readonly<Record<string, unknown>>
  /** `*.updated` only: the columns that changed. */
  readonly changed?: readonly string[]
  /** `*.deleted` only: `true` for a soft delete. */
  readonly soft?: boolean
}

/**
 * Is `payload` a framework model event's payload? `table` and `model` are strings, `key` is
 * present, `record` is a plain object, and `changed` / `soft`, when present, have their types.
 *
 * @example
 * isModelPayload({ table: 'posts', model: 'Post', key: 1, record: { id: 1 } }) // true
 */
export function isModelPayload(payload: unknown): payload is ModelPayload {
  if (
    !isPlainObject(payload) ||
    typeof payload['table'] !== 'string' ||
    typeof payload['model'] !== 'string' ||
    !('key' in payload) ||
    !isPlainObject(payload['record'])
  )
    return false
  const changed = payload['changed']
  const soft = payload['soft']
  return (
    (changed === undefined ||
      (Array.isArray(changed) && changed.every((column) => typeof column === 'string'))) &&
    (soft === undefined || typeof soft === 'boolean')
  )
}

/**
 * The `data` member for `payload` under the event's settings (see the module docs). For a model
 * event with `fields`: the record picked to `fields`, plus `changed` filtered to `fields` (on
 * updates) and `soft` (on deletes); those two names are therefore reserved in a model event's
 * `data`. Without `fields`: `{ id: key }`.
 *
 * @example
 * dataFor(postCreated, { table: 'posts', model: 'Post', key: 1, record: { id: 1, title: 'Hi', secret: 'x' } })
 * // { id: 1, title: 'Hi' } when fields is ['id', 'title']
 */
export function dataFor(event: EventSettings, payload: unknown): unknown {
  if (isModelPayload(payload)) {
    if (event.fields === undefined) return { id: payload.key }
    const fields = event.fields
    const data = pick(payload.record, fields)
    if (payload.changed !== undefined)
      data['changed'] = payload.changed.filter((column) => fields.includes(column))
    if (payload.soft !== undefined) data['soft'] = payload.soft
    return data
  }
  if (event.fields !== undefined && isPlainObject(payload)) return pick(payload, event.fields)
  return payload
}

function pick(
  source: Readonly<Record<string, unknown>>,
  fields: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const field of fields) if (Object.hasOwn(source, field)) out[field] = source[field]
  return out
}

/**
 * The exact JSON body for an event: `{"type":…,"timestamp":…,"data":…}`.
 *
 * @throws WebhooksError `webhooks_invalid_payload` when `data` is not plain JSON data (functions,
 * `bigint`, class instances other than `Date`, cycles, prototype keys, deeper than
 * {@link MAX_DEPTH}); `webhooks_payload_too_large` over `maxBytes`
 * @example
 * buildBody('invoice.paid', '2026-12-28T10:00:00.000Z', { id: 7 }, 65_536)
 */
export function buildBody(
  type: string,
  timestamp: string,
  data: unknown,
  maxBytes: number,
): string {
  const body = JSON.stringify({ type, timestamp, data: plain(data, 0, new Set()) })
  if (Buffer.byteLength(body) > maxBytes)
    throw new WebhooksError('webhooks_payload_too_large', {
      message: `The webhook body is larger than ${maxBytes} bytes.`,
    })
  return body
}

/**
 * A plain-data copy of `value`: what `JSON.stringify` would send, refusing anything that would
 * silently change on the way (a function dropped, a `Map` sent as `{}`, a `bigint` throwing late).
 */
function plain(value: unknown, depth: number, seen: Set<object>): unknown {
  if (depth > MAX_DEPTH) throw notPlain('nested too deeply')
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw notPlain('a number that is not finite')
    return value
  }
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw notPlain('an invalid date')
    return value.toISOString()
  }
  if (typeof value !== 'object') throw notPlain(`a ${typeof value}`)
  if (seen.has(value)) throw notPlain('a cycle')
  seen.add(value)
  try {
    if (Array.isArray(value)) return value.map((item) => plain(item, depth + 1, seen))
    if (!isPlainObject(value)) throw notPlain('a class instance')
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype')
        throw notPlain('a prototype key')
      if (item === undefined) continue
      out[key] = plain(item, depth + 1, seen)
    }
    return out
  } finally {
    seen.delete(value)
  }
}

function notPlain(what: string): WebhooksError {
  return new WebhooksError('webhooks_invalid_payload', {
    message: `A webhook payload must be plain JSON data; it contains ${what}.`,
    hint: 'Send plain objects, arrays, strings, finite numbers, booleans, null and dates.',
  })
}
