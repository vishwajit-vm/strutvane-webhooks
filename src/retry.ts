/**
 * What an attempt's result means, and when to try again (RFC-0035 §6.2, §6.3). Pure functions, so
 * every rule is unit-tested without a network.
 *
 * Rules follow the Standard Webhooks specification 1.0.0 (read 2026-12-28): any `2xx` succeeds;
 * `3xx` fails and is retried (redirects are never followed; the receiver should change the URL):
 * a `301`/`302`/`303`/`307`/`308` with a `Location` header makes the framework's client stop
 * with `too_many_redirects` before reporting the response (so no status code is kept), any
 * other `3xx` comes back as a response and fails as `http_status` with its code; `410 Gone`
 * disables the endpoint; `429`, `502`, `503` and `504` ask the sender to slow down, so their
 * `Retry-After` is honoured; everything else (other statuses, timeouts, connection errors) is
 * retried with exponential backoff and jitter.
 *
 * @module
 */

/** Why an attempt ended, as stored in `webhook_attempts.error` (never a message). */
export type AttemptError =
  | 'http_status'
  | 'timeout'
  | 'connection_failed'
  | 'dns_failed'
  | 'response_too_large'
  | 'too_many_redirects'
  | 'ssrf_blocked'
  | 'invalid_url'
  | 'invalid_header'
  | 'secret_unreadable'
  | 'send_failed'
  /** The payload was dropped (`payloadRetentionDays`): there is nothing to sign, so nothing is sent. */
  | 'payload_missing'

/**
 * What to do after an attempt.
 *
 * - `succeeded`: done; reset the endpoint's failure count.
 * - `retry`: count a failure, try again after the backoff (at least `retryAfterSeconds`).
 * - `fail`: count a failure, stop this delivery.
 * - `disable`: stop this delivery and disable the endpoint with `reason`.
 */
export type AttemptVerdict =
  | { readonly kind: 'succeeded' }
  | { readonly kind: 'retry'; readonly error: AttemptError; readonly retryAfterSeconds?: number }
  | { readonly kind: 'fail'; readonly error: AttemptError }
  | { readonly kind: 'disable'; readonly error: AttemptError; readonly reason: DisableReason }

/** Why an endpoint was disabled (stored in `webhook_endpoints.disabled_reason`). */
export type DisableReason = 'failures' | 'gone' | 'address_blocked' | 'secret_unreadable' | 'manual'

/** The longest wait a `Retry-After` header can ask for (24 hours). */
export const MAX_RETRY_AFTER_SECONDS = 86_400

const THROTTLE = new Set([429, 502, 503, 504])

/**
 * The verdict for an HTTP response.
 *
 * @example
 * verdictForStatus(204, null, Date.now()) // { kind: 'succeeded' }
 * verdictForStatus(410, null, Date.now()) // { kind: 'disable', error: 'http_status', reason: 'gone' }
 */
export function verdictForStatus(
  status: number,
  retryAfter: string | null,
  now: number,
): AttemptVerdict {
  if (status >= 200 && status < 300) return { kind: 'succeeded' }
  if (status === 410) return { kind: 'disable', error: 'http_status', reason: 'gone' }
  if (THROTTLE.has(status)) {
    const wait = parseRetryAfter(retryAfter, now)
    return wait === undefined
      ? { kind: 'retry', error: 'http_status' }
      : { kind: 'retry', error: 'http_status', retryAfterSeconds: wait }
  }
  return { kind: 'retry', error: 'http_status' }
}

/**
 * The verdict for an error the HTTP client threw (its `code`), or a non-client error.
 *
 * @example
 * verdictForError('ssrf_blocked') // { kind: 'disable', error: 'ssrf_blocked', reason: 'address_blocked' }
 */
export function verdictForError(code: string | undefined): AttemptVerdict {
  switch (code) {
    case 'ssrf_blocked':
      return { kind: 'disable', error: 'ssrf_blocked', reason: 'address_blocked' }
    case 'invalid_url':
    case 'invalid_header':
      return { kind: 'fail', error: code }
    case 'timeout':
    case 'connection_failed':
    case 'dns_failed':
    case 'response_too_large':
    case 'too_many_redirects':
      return { kind: 'retry', error: code }
    default:
      return { kind: 'retry', error: 'send_failed' }
  }
}

/**
 * Seconds from a `Retry-After` header (delta seconds or an HTTP date), capped at
 * {@link MAX_RETRY_AFTER_SECONDS}; `undefined` when absent or unreadable.
 *
 * @example
 * parseRetryAfter('120', Date.now()) // 120
 */
export function parseRetryAfter(value: string | null, now: number): number | undefined {
  if (value === null) return undefined
  const text = value.trim()
  if (/^\d{1,10}$/.test(text)) return Math.min(Number(text), MAX_RETRY_AFTER_SECONDS)
  if (text.length > 64) return undefined
  const at = Date.parse(text)
  if (Number.isNaN(at)) return undefined
  return Math.min(Math.max(0, Math.ceil((at - now) / 1000)), MAX_RETRY_AFTER_SECONDS)
}

/**
 * The delay in seconds before the attempt after `attempt` (1-based) failed: the schedule's value
 * (the last repeats) with ±10 % jitter, and never shorter than `retryAfterSeconds`.
 *
 * @example
 * nextDelaySeconds([5, 300], 1, undefined, () => 0.5) // 5
 */
export function nextDelaySeconds(
  backoff: readonly number[],
  attempt: number,
  retryAfterSeconds: number | undefined,
  random: () => number = Math.random,
): number {
  const base = backoff[Math.min(Math.max(attempt, 1), backoff.length) - 1] ?? 60
  const jittered = Math.max(1, Math.round(base * (0.9 + 0.2 * random())))
  return retryAfterSeconds === undefined ? jittered : Math.max(jittered, retryAfterSeconds)
}
