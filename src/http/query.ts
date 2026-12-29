/**
 * Strict query-string parsing for the admin API: only the documented parameters, each once, each
 * in its documented shape. A typo (`?staus=failed`) is a `400`, not a silently unfiltered list.
 *
 * @module
 */
import { WebhooksError } from '../errors.ts'
import { isEventName, publicId } from '../names.ts'
import { DELIVERY_STATUSES, type DeliveryStatus } from '../store.ts'

/** The default and largest page size. */
export const DEFAULT_PAGE_SIZE = 25
export const MAX_PAGE_SIZE = 100

/**
 * The endpoints list's query.
 *
 * @example
 * parseEndpointsQuery(new URLSearchParams('limit=10'))
 */
export interface EndpointsQuery {
  readonly cursor: string | undefined
  readonly limit: number
}

/**
 * The deliveries list's query.
 *
 * @example
 * parseDeliveriesQuery(new URLSearchParams('status=failed'))
 */
export interface DeliveriesQuery extends EndpointsQuery {
  readonly endpointId: string | undefined
  readonly status: DeliveryStatus | undefined
  readonly event: string | undefined
}

/**
 * Parse the endpoints list's query (`cursor`, `limit`).
 *
 * @throws WebhooksError `webhooks_invalid_query`
 * @example
 * parseEndpointsQuery(ctx.query)
 */
export function parseEndpointsQuery(params: URLSearchParams): EndpointsQuery {
  const values = single(params, ['cursor', 'limit'])
  return { cursor: idParam(values.get('cursor'), 'cursor'), limit: limitParam(values.get('limit')) }
}

/**
 * Parse the deliveries list's query (`endpoint`, `status`, `event`, `cursor`, `limit`).
 *
 * @throws WebhooksError `webhooks_invalid_query`
 * @example
 * parseDeliveriesQuery(ctx.query)
 */
export function parseDeliveriesQuery(params: URLSearchParams): DeliveriesQuery {
  const values = single(params, ['endpoint', 'status', 'event', 'cursor', 'limit'])
  const status = values.get('status')
  if (status !== undefined && !(DELIVERY_STATUSES as readonly string[]).includes(status))
    bad(`status must be one of ${DELIVERY_STATUSES.join(', ')}`)
  const event = values.get('event')
  if (event !== undefined && !isEventName(event) && event !== 'webhook.ping')
    bad('event must be an event name such as invoice.paid')
  return {
    endpointId: idParam(values.get('endpoint'), 'endpoint'),
    status: status as DeliveryStatus | undefined,
    event,
    cursor: idParam(values.get('cursor'), 'cursor'),
    limit: limitParam(values.get('limit')),
  }
}

/**
 * Refuse any query parameter (routes that take none).
 *
 * @throws WebhooksError `webhooks_invalid_query`
 * @example
 * parseNoQuery(ctx.query)
 */
export function parseNoQuery(params: URLSearchParams): void {
  single(params, [])
}

function idParam(value: string | undefined, name: string): string | undefined {
  if (value === undefined) return undefined
  return publicIdOrBad(value, name)
}

/**
 * The `{id}` of a route: an endpoint's or a delivery's public id (a UUID). Anything else is a
 * `400`, never a lookup (RFC-0035 §8).
 *
 * @throws WebhooksError `webhooks_invalid_query`
 * @example
 * const id = parsePathId(ctx.param('id'))
 */
export function parsePathId(value: string | undefined): string {
  return publicIdOrBad(value ?? '', 'id')
}

function publicIdOrBad(value: string, name: string): string {
  const id = publicId(value)
  if (id === undefined) bad(`${name} must be an id such as 0193b2a4-c0de-7000-8000-00000000000a`)
  return id
}

function limitParam(value: string | undefined): number {
  if (value === undefined) return DEFAULT_PAGE_SIZE
  if (!/^[0-9]{1,3}$/.test(value) || Number(value) < 1 || Number(value) > MAX_PAGE_SIZE)
    bad(`limit must be a whole number from 1 to ${MAX_PAGE_SIZE}`)
  return Number(value)
}

function single(params: URLSearchParams, allowed: readonly string[]): Map<string, string> {
  const values = new Map<string, string>()
  for (const [name, value] of params) {
    if (!allowed.includes(name))
      bad(
        allowed.length === 0
          ? 'this route takes no query parameters'
          : `unknown parameter (allowed: ${allowed.join(', ')})`,
      )
    if (values.has(name)) bad(`${name} may be given once`)
    values.set(name, value)
  }
  return values
}

function bad(message: string): never {
  throw new WebhooksError('webhooks_invalid_query', { message })
}
