/**
 * The webhooks package's error codes, issue messages and its error class.
 *
 * Every problem the package answers with (RFC 9457, RFC-0003) carries a stable, lowercase
 * `snake_case` `code` and a hint that says how to fix it; a validation problem carries every issue
 * at once. Titles, hints and issue messages come from the fixed catalogs below: they never echo
 * request input, URLs, secrets, SQL or stack traces (an issue's `params` hold limits and names of
 * ours only).
 *
 * @module
 */
import type { ValidationIssue } from '@strutvane/framework/contracts'
import type { UniqueIndex } from './names.ts'

/**
 * The stable problem codes.
 *
 * @example
 * const code: WebhooksErrorCode = 'webhooks_not_found'
 */
export type WebhooksErrorCode =
  | 'webhooks_invalid_config'
  | 'webhooks_not_installed'
  | 'webhooks_invalid_query'
  | 'webhooks_validation_failed'
  | 'webhooks_unauthenticated'
  | 'webhooks_forbidden'
  | 'webhooks_tenant_required'
  | 'webhooks_not_found'
  | 'webhooks_conflict'
  | 'webhooks_limit_reached'
  | 'webhooks_rate_limited'
  | 'webhooks_unknown_event'
  | 'webhooks_payload_too_large'
  | 'webhooks_signature_invalid'
  | 'webhooks_replayed'
  | 'webhooks_invalid_payload'
  | 'webhooks_unavailable'
  | 'webhooks_runs_failed'

/** One catalog entry: the HTTP status, the title and how to fix it. */
export interface WebhooksProblem {
  readonly status: number
  readonly title: string
  readonly hint: string
}

/**
 * The problem catalog.
 *
 * @example
 * PROBLEMS.webhooks_not_found.status // 404
 */
export const PROBLEMS: Readonly<Record<WebhooksErrorCode, WebhooksProblem>> = Object.freeze({
  webhooks_invalid_config: {
    status: 500,
    title: 'Webhooks are misconfigured',
    hint: 'Fix the setting named in the message in config/webhooks.ts.',
  },
  webhooks_not_installed: {
    status: 500,
    title: 'Webhooks are not installed',
    hint: 'List WebhooksServiceProvider in bootstrap/providers.ts (node strut install:webhooks does it).',
  },
  webhooks_invalid_query: {
    status: 400,
    title: 'Invalid query parameter',
    hint: 'Use only the documented parameters, each once, with the documented values.',
  },
  webhooks_validation_failed: {
    status: 422,
    title: 'The webhooks request is invalid',
    hint: 'Fix every issue listed in issues.',
  },
  webhooks_unauthenticated: {
    status: 401,
    title: 'Sign in to manage webhooks',
    hint: 'Send the request as a signed-in user.',
  },
  webhooks_forbidden: {
    status: 403,
    title: 'Not allowed',
    hint: 'Ask for the permission in app/policies/webhook-endpoint.policy.ts.',
  },
  webhooks_tenant_required: {
    status: 403,
    title: 'Webhooks are kept per team',
    hint: 'Send the request as a member of a team (tenant).',
  },
  webhooks_not_found: {
    status: 404,
    title: 'Not found',
    hint: 'It does not exist, or you may not view it.',
  },
  webhooks_conflict: {
    status: 409,
    title: 'Not possible in this state',
    hint: 'Only failed or cancelled deliveries of an enabled endpoint can be retried.',
  },
  webhooks_limit_reached: {
    status: 409,
    title: 'Too many endpoints',
    hint: 'Delete an endpoint you no longer use, or raise endpoints.maxPerTenant in config/webhooks.ts.',
  },
  webhooks_rate_limited: {
    status: 429,
    title: 'Too soon',
    hint: 'This endpoint was pinged less than a minute ago: wait a minute and ping it again.',
  },
  webhooks_unknown_event: {
    status: 500,
    title: 'This event is not in the webhook catalogue',
    hint: 'List the event under events in config/webhooks.ts before sending it.',
  },
  webhooks_payload_too_large: {
    status: 413,
    title: 'The webhook payload is too large',
    hint: 'Send less data (only ids and the fields receivers need), or raise the configured limit.',
  },
  webhooks_signature_invalid: {
    status: 401,
    title: 'The webhook signature is not valid',
    hint: 'Sign with the shared secret over "<webhook-id>.<webhook-timestamp>.<body>" and send a current timestamp.',
  },
  webhooks_replayed: {
    status: 409,
    title: 'This webhook was already received',
    hint: 'A message id is accepted once; this one was processed before.',
  },
  webhooks_invalid_payload: {
    status: 400,
    title: 'The webhook payload is not valid JSON',
    hint: 'Send a JSON body without __proto__, constructor or prototype keys and at most 32 levels deep.',
  },
  webhooks_unavailable: {
    status: 503,
    title: 'Webhooks are not available',
    hint: 'Run node strut migrate to create the webhook tables; the app log (module webhooks) has the details.',
  },
  webhooks_runs_failed: {
    status: 500,
    title: 'The command failed for some tenants',
    hint: 'The app log (module webhooks) names each tenant and its error; the other tenants were handled.',
  },
})

/**
 * Issue codes and their messages (`:attribute` is the field's label, `:max` a limit of ours).
 *
 * @example
 * ISSUE_MESSAGES.too_long // 'The :attribute may have at most :max characters.'
 */
export const ISSUE_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  required: 'The :attribute is required.',
  invalid_type: 'The :attribute has the wrong type.',
  unknown_key: 'This field is not accepted.',
  empty: 'The :attribute is empty.',
  too_long: 'The :attribute may have at most :max characters.',
  too_many: 'At most :max items are accepted.',
  invalid_characters: 'The :attribute contains control characters.',
  invalid_url: 'The :attribute must be an absolute URL.',
  insecure_url: 'The :attribute must use https.',
  url_credentials: 'The :attribute may not contain a user name or password.',
  url_fragment: 'The :attribute may not contain a fragment (#…).',
  ip_literal: 'The :attribute must use a host name, not an IP address.',
  internal_host: 'The :attribute points at a local or internal host name.',
  url_host_not_allowed:
    'The :attribute points at a host webhooks may not reach (this app, or a cloud host address).',
  url_port_not_allowed:
    'The :attribute uses a port webhooks may not reach (allowed ports: endpoints.ports in config/webhooks.ts).',
  unknown_event: 'This event is not in the catalogue.',
  event_not_permitted: 'You may not subscribe endpoints to this event.',
  duplicate: 'This value is listed twice.',
  nothing_to_change: 'Give at least one field to change.',
})

/** The most issues one problem carries. */
export const MAX_ISSUES = 20

/**
 * One issue with its message from the catalog.
 *
 * @example
 * issue(['url'], 'insecure_url', {}, 'url')
 */
export function issue(
  path: readonly (string | number)[],
  code: string,
  params: Readonly<Record<string, string | number>> = {},
  attribute = 'value',
): ValidationIssue {
  let message = ISSUE_MESSAGES[code] ?? 'The :attribute is invalid.'
  for (const [name, value] of Object.entries({ attribute, ...params }))
    message = message.replaceAll(`:${name}`, String(value))
  return {
    path: [...path],
    field: path.join('.'),
    code,
    ...(Object.keys(params).length === 0 ? {} : { params: { ...params } }),
    message,
  }
}

/**
 * An error the webhooks package raises on purpose: a code, a fixed message, a hint and, for
 * validation, the issues.
 *
 * @example
 * throw new WebhooksError('webhooks_validation_failed', { issues: [issue(['url'], 'required')] })
 */
export class WebhooksError extends Error {
  /** The stable, lowercase code. */
  readonly code: WebhooksErrorCode
  /** How to fix it. */
  readonly hint: string
  /** The HTTP status this error answers with. */
  readonly status: number
  /** For `webhooks_validation_failed`: every issue (at most {@link MAX_ISSUES}). */
  readonly issues: readonly ValidationIssue[]

  constructor(
    code: WebhooksErrorCode,
    options: {
      readonly message?: string
      readonly hint?: string
      readonly issues?: readonly ValidationIssue[]
      readonly cause?: unknown
    } = {},
  ) {
    const known = PROBLEMS[code]
    super(
      options.message ?? known.title,
      options.cause === undefined ? undefined : { cause: options.cause },
    )
    this.name = 'WebhooksError'
    this.code = code
    this.hint = options.hint ?? known.hint
    this.status = known.status
    this.issues = (options.issues ?? []).slice(0, MAX_ISSUES)
  }
}

/**
 * Is `value` a {@link WebhooksError}?
 *
 * @example
 * if (isWebhooksError(error)) return problemFrom(error)
 */
export function isWebhooksError(value: unknown): value is WebhooksError {
  return value instanceof WebhooksError
}

/**
 * A validation error for a list of issues.
 *
 * @example
 * throw invalid([issue(['events'], 'too_many', { max: 50 })])
 */
export function invalid(issues: readonly ValidationIssue[]): WebhooksError {
  return new WebhooksError('webhooks_validation_failed', { issues })
}

/**
 * A config error naming the setting.
 *
 * @example
 * throw configError('delivery.timeoutMs', 'a whole number from 1000 to 60000')
 */
export function configError(name: string, expected: string): WebhooksError {
  return new WebhooksError('webhooks_invalid_config', {
    message: `config/webhooks.ts: ${name} must be ${expected}.`,
  })
}

/**
 * Did the ORM refuse a statement because no tenant is active? Checked by name and code: the
 * framework has two `TenantRequiredError` classes on 0.5.8 (RFC-0035 §11 gap 7).
 *
 * @example
 * if (isTenantRequired(error)) return problem('webhooks_tenant_required')
 */
export function isTenantRequired(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const code = (error as { readonly code?: unknown }).code
  return error.name === 'TenantRequiredError' || code === 'tenant_required'
}

const TRANSIENT_CODES = new Set<unknown>([
  '40001', // PostgreSQL serialization_failure
  '40P01', // PostgreSQL deadlock_detected
  'ER_LOCK_DEADLOCK', // MySQL / MariaDB 1213
  'ER_LOCK_WAIT_TIMEOUT', // MySQL / MariaDB 1205
  1213,
  1205,
  'SQLITE_BUSY',
])

/**
 * Did a statement lose a lock race (deadlock, serialization failure, lock wait timeout)? Such a
 * statement changed nothing and may simply be tried again later. The driver's code is looked for
 * on the error and on its causes, because the framework wraps driver errors.
 *
 * @example
 * if (isTransientConflict(error)) return undefined // the sweep tries again
 */
export function isTransientConflict(error: unknown): boolean {
  let current: unknown = error
  for (let depth = 0; depth < 5 && current instanceof Error; depth += 1) {
    const fields = current as { readonly code?: unknown; readonly errno?: unknown }
    if (TRANSIENT_CODES.has(fields.code) || TRANSIENT_CODES.has(fields.errno)) return true
    current = (current as { readonly cause?: unknown }).cause
  }
  return false
}

/**
 * Did the database refuse a duplicate (the ORM's `UniqueViolationError`, or a driver error on a
 * direct statement)? Matched by name and code so every engine's shape counts. **Any** unique
 * index: code that settles a race on one index uses {@link isUniqueViolationOn} instead, so no
 * other duplicate is swallowed.
 *
 * @example
 * if (isUniqueViolation(error)) return false
 */
export function isUniqueViolation(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const code = (error as { readonly code?: unknown }).code
  return (
    error.name === 'UniqueViolationError' ||
    code === 'unique_violation' ||
    code === '23505' ||
    code === 'SQLITE_CONSTRAINT_UNIQUE' ||
    code === 'ER_DUP_ENTRY'
  )
}

/** node:sqlite's extended result code for a unique constraint (`SQLITE_CONSTRAINT_UNIQUE`). */
const SQLITE_CONSTRAINT_UNIQUE = 2067

/**
 * Did the database refuse a duplicate on **this** unique index (RFC-0035 §6.7)? Both must hold,
 * on the error or one of its causes (the ORM wraps the driver's error in its
 * `UniqueViolationError`, whose `columns` leave the tenant column out):
 *
 * - **the engine's code:** PostgreSQL `23505`; MySQL / MariaDB `ER_DUP_ENTRY` or errno 1062;
 *   SQLite `SQLITE_CONSTRAINT_UNIQUE` (better-sqlite3's code, or node:sqlite's extended result
 *   code 2067 under `ERR_SQLITE_ERROR`);
 * - **the index:** PostgreSQL's `constraint` field, or the key MySQL names at the end of its
 *   message (`for key 'table.name'`, MariaDB without the table), equals `index.name`. SQLite names
 *   columns, not the index (`UNIQUE constraint failed: t.tenant_id, t.slot`): every column must be
 *   of `index.table`, and the columns other than `tenantColumn` must be exactly `index.columns`.
 *
 * So a duplicate on another index (an endpoint's uuid while settling a slot race, a primary key)
 * is never mistaken for the race being settled: it is rethrown.
 *
 * @example
 * catch (error) { if (!isUniqueViolationOn(error, ENDPOINT_SLOT_INDEX, 'tenant_id')) throw error }
 */
export function isUniqueViolationOn(
  error: unknown,
  index: UniqueIndex,
  tenantColumn?: string,
): boolean {
  let current: unknown = error
  for (let depth = 0; depth < 6 && typeof current === 'object' && current !== null; depth += 1) {
    if (engineUnique(current) && namesIndex(current, index, tenantColumn)) return true
    current = (current as { readonly cause?: unknown }).cause
  }
  return false
}

function engineUnique(error: object): boolean {
  const fields = error as {
    readonly code?: unknown
    readonly errno?: unknown
    readonly errcode?: unknown
  }
  return (
    fields.code === '23505' ||
    fields.code === 'ER_DUP_ENTRY' ||
    fields.errno === 1062 ||
    fields.code === 'SQLITE_CONSTRAINT_UNIQUE' ||
    fields.errcode === SQLITE_CONSTRAINT_UNIQUE
  )
}

function namesIndex(error: object, index: UniqueIndex, tenantColumn: string | undefined): boolean {
  const fields = error as {
    readonly constraint?: unknown
    readonly message?: unknown
    readonly sqlMessage?: unknown
  }
  if (fields.constraint === index.name) return true
  const message =
    typeof fields.sqlMessage === 'string'
      ? fields.sqlMessage
      : typeof fields.message === 'string'
        ? fields.message
        : ''
  const key = /for key '([^']+)'\s*$/.exec(message)?.[1]
  if (key !== undefined && key.slice(key.lastIndexOf('.') + 1) === index.name) return true
  const listed = /UNIQUE constraint failed: (.+)$/m.exec(message)?.[1]
  if (listed === undefined) return false
  const columns: string[] = []
  for (const part of listed.split(',')) {
    const qualified = part.trim()
    if (!qualified.startsWith(`${index.table}.`)) return false
    const column = qualified.slice(index.table.length + 1)
    if (column !== tenantColumn) columns.push(column)
  }
  return (
    columns.length === index.columns.length &&
    index.columns.every((column) => columns.includes(column))
  )
}

/**
 * The name and code of an error, for logs: never its message (a database message can quote data,
 * an HTTP error can quote a URL with a token in it).
 *
 * @example
 * logger.warn('webhooks: a delivery failed', errorFields(error))
 */
export function errorFields(error: unknown): Readonly<Record<string, string>> {
  if (!(error instanceof Error)) return { error: typeof error }
  const code = (error as { readonly code?: unknown }).code
  return typeof code === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(code)
    ? { error: error.name, code }
    : { error: error.name }
}
