/**
 * Validation of the admin API's request bodies. Every issue is collected (the response lists them
 * all), members are an exact allow-list (an unknown member is an issue, never ignored), and no
 * issue echoes the value it refused.
 *
 * @module
 */
import type { ValidationIssue } from '@strutvane/framework/contracts'
import { invalid, issue } from './errors.ts'
import { hasControlCharacters } from './names.ts'
import type { WebhooksSettings } from './settings.ts'
import { urlIssues } from './url.ts'

/** The longest endpoint description. */
export const MAX_DESCRIPTION = 255

/** The most events one endpoint may subscribe to. */
export const MAX_SUBSCRIPTIONS = 50

/**
 * A new endpoint, validated.
 *
 * @example
 * const draft: EndpointDraft = { url: 'https://hooks.example.com/in', description: '', events: ['invoice.paid'] }
 */
export interface EndpointDraft {
  readonly url: string
  readonly description: string
  readonly events: readonly string[]
}

/**
 * A change to an endpoint, validated (`enabled: true` re-enables it and resets its failure count;
 * `false` disables it by hand).
 *
 * @example
 * const patch: EndpointPatch = { events: ['invoice.paid', 'invoice.refunded'] }
 */
export interface EndpointPatch {
  readonly url?: string
  readonly description?: string
  readonly events?: readonly string[]
  readonly enabled?: boolean
}

const CREATE_MEMBERS = ['url', 'description', 'events'] as const
const UPDATE_MEMBERS = ['url', 'description', 'events', 'enabled'] as const

/**
 * Validate a create body.
 *
 * @throws WebhooksError `webhooks_validation_failed` with every issue
 * @example
 * checkCreate({ url: 'https://hooks.example.com/in', events: ['invoice.paid'] }, settings)
 */
export function checkCreate(
  body: Readonly<Record<string, unknown>>,
  settings: WebhooksSettings,
): EndpointDraft {
  const issues = unknownMembers(body, CREATE_MEMBERS)
  issues.push(...urlIssues(body['url'], settings.endpoints))
  const description = descriptionOf(body['description'], issues)
  const events = eventsOf(body['events'], settings, issues, true)
  if (issues.length > 0) throw invalid(issues)
  return { url: String(body['url']), description: description ?? '', events: events ?? [] }
}

/**
 * Validate an update body (at least one member).
 *
 * @throws WebhooksError `webhooks_validation_failed` with every issue
 * @example
 * checkUpdate({ enabled: true }, settings)
 */
export function checkUpdate(
  body: Readonly<Record<string, unknown>>,
  settings: WebhooksSettings,
): EndpointPatch {
  const issues = unknownMembers(body, UPDATE_MEMBERS)
  if (Object.keys(body).length === 0) issues.push(issue([], 'nothing_to_change', {}, 'request'))
  const patch: { -readonly [K in keyof EndpointPatch]: EndpointPatch[K] } = {}
  if (body['url'] !== undefined) {
    const found = urlIssues(body['url'], settings.endpoints)
    issues.push(...found)
    if (found.length === 0) patch.url = String(body['url'])
  }
  const description = descriptionOf(body['description'], issues)
  if (description !== undefined) patch.description = description
  const events = eventsOf(body['events'], settings, issues, false)
  if (events !== undefined) patch.events = events
  if (body['enabled'] !== undefined) {
    if (typeof body['enabled'] === 'boolean') patch.enabled = body['enabled']
    else issues.push(issue(['enabled'], 'invalid_type', {}, 'enabled'))
  }
  if (issues.length > 0) throw invalid(issues)
  return patch
}

/**
 * A rotation request, validated (RFC-0035 §5.3).
 *
 * @example
 * const options: RotateRequest = { keepPrevious: false }
 */
export interface RotateRequest {
  readonly keepPrevious?: boolean
}

const ROTATE_MEMBERS = ['keepPrevious'] as const

/**
 * Validate a rotate body: `{}` or `{ "keepPrevious": <boolean> }`, nothing else (an unknown
 * member is an `unknown_key` issue).
 *
 * @throws WebhooksError `webhooks_validation_failed` with every issue
 * @example
 * checkRotate({ keepPrevious: false }) // { keepPrevious: false }
 */
export function checkRotate(body: Readonly<Record<string, unknown>>): RotateRequest {
  const issues = unknownMembers(body, ROTATE_MEMBERS)
  const keep = body['keepPrevious']
  if (keep !== undefined && typeof keep !== 'boolean')
    issues.push(issue(['keepPrevious'], 'invalid_type', {}, 'keepPrevious'))
  if (issues.length > 0) throw invalid(issues)
  return typeof keep === 'boolean' ? { keepPrevious: keep } : {}
}

/**
 * An issue for every member not in `allowed` (at most 20, names clipped to 64 characters).
 *
 * @example
 * unknownMembers({ urll: 'x' }, ['url']) // one issue
 */
export function unknownMembers(
  body: Readonly<Record<string, unknown>>,
  allowed: readonly string[],
): ValidationIssue[] {
  return Object.keys(body)
    .filter((member) => !allowed.includes(member))
    .slice(0, 20)
    .map((member) => issue([member.slice(0, 64)], 'unknown_key', {}, 'field'))
}

function descriptionOf(value: unknown, issues: ValidationIssue[]): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') {
    issues.push(issue(['description'], 'invalid_type', {}, 'description'))
    return undefined
  }
  if (value.length > MAX_DESCRIPTION) {
    issues.push(issue(['description'], 'too_long', { max: MAX_DESCRIPTION }, 'description'))
    return undefined
  }
  if (hasControlCharacters(value)) {
    issues.push(issue(['description'], 'invalid_characters', {}, 'description'))
    return undefined
  }
  return value.trim()
}

function eventsOf(
  value: unknown,
  settings: WebhooksSettings,
  issues: ValidationIssue[],
  required: boolean,
): readonly string[] | undefined {
  if (value === undefined) {
    if (required) issues.push(issue(['events'], 'required', {}, 'events'))
    return undefined
  }
  if (!Array.isArray(value)) {
    issues.push(issue(['events'], 'invalid_type', {}, 'events'))
    return undefined
  }
  if (value.length === 0) {
    issues.push(issue(['events'], 'empty', {}, 'events'))
    return undefined
  }
  if (value.length > MAX_SUBSCRIPTIONS) {
    issues.push(issue(['events'], 'too_many_events', { max: MAX_SUBSCRIPTIONS }, 'events'))
    return undefined
  }
  const before = issues.length
  const seen = new Set<string>()
  value.forEach((name: unknown, index) => {
    if (typeof name !== 'string') issues.push(issue(['events', index], 'invalid_type', {}, 'event'))
    else if (!Object.hasOwn(settings.events, name))
      issues.push(issue(['events', index], 'event_not_listed', {}, 'event'))
    else if (seen.has(name)) issues.push(issue(['events', index], 'duplicate', {}, 'event'))
    else seen.add(name)
  })
  return issues.length === before ? [...seen] : undefined
}
