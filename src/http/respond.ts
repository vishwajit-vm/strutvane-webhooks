/**
 * JSON and problem responses with the package's security headers.
 *
 * Every response is `no-store` (endpoint URLs, the one-time secret and payloads must not sit in a
 * shared cache) and can't be framed or sniffed. Problems are RFC 9457 documents built from the
 * fixed catalog in `errors.ts`: a stable `code`, a title, a hint, and for validation every issue.
 *
 * @module
 */
import { PROBLEMS, type WebhooksError, type WebhooksErrorCode } from '../errors.ts'

/** Headers on every response of the package. */
export const BASE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
  'x-frame-options': 'DENY',
  'cross-origin-resource-policy': 'same-origin',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
})

/**
 * A JSON response (a `204` has no body; a `4xx`/`5xx` is `application/problem+json`).
 *
 * @example
 * return json(200, { data: view })
 */
export function json(status: number, value: unknown): Response {
  if (status === 204) return new Response(null, { status, headers: { ...BASE_HEADERS } })
  const type = status >= 400 ? 'application/problem+json' : 'application/json; charset=utf-8'
  return new Response(JSON.stringify(value), {
    status,
    headers: { ...BASE_HEADERS, 'content-type': type },
  })
}

/**
 * The problem for a code, from the catalog.
 *
 * @example
 * return problem('webhooks_forbidden')
 */
export function problem(code: WebhooksErrorCode): Response {
  const known = PROBLEMS[code]
  return json(known.status, {
    type: 'about:blank',
    title: known.title,
    status: known.status,
    code,
    hint: known.hint,
  })
}

/**
 * The problem for a {@link WebhooksError} (its message is one of ours, never input).
 *
 * @example
 * if (isWebhooksError(error)) return problemFrom(error)
 */
export function problemFrom(error: WebhooksError): Response {
  const fieldErrors: Record<string, string[]> = Object.create(null) as Record<string, string[]>
  for (const item of error.issues) {
    const list = fieldErrors[item.field] ?? []
    list.push(item.message)
    fieldErrors[item.field] = list
  }
  return json(error.status, {
    type: 'about:blank',
    title: PROBLEMS[error.code].title,
    status: error.status,
    code: error.code,
    detail: error.message,
    hint: error.hint,
    ...(error.issues.length === 0 ? {} : { issues: error.issues, fieldErrors }),
  })
}
