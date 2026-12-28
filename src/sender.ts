/**
 * One delivery attempt over HTTP: sign, send through the framework's SSRF-guarded client, and
 * turn the result into a verdict (`retry.ts`).
 *
 * **The SSRF guard runs on every attempt**, not only when the endpoint is saved: the framework's
 * `HttpClient` resolves the host name once, refuses private, loopback, link-local, CGNAT and
 * cloud-metadata addresses (IPv4 and IPv6, mapped forms included), and connects to exactly the
 * address it checked, so a DNS answer that changes between the check and the connection (DNS
 * rebinding) can't reach an internal service. Redirects are never followed (`maxRedirects(0)`):
 * a `3xx` would otherwise be a second, unchecked target, and the Standard Webhooks specification
 * treats it as a failure anyway. The response body is read up to `maxResponseBytes` and then
 * thrown away: it is never stored or logged.
 *
 * @module
 */
import type { HttpClient } from '@strutvane/framework'
import { type AttemptVerdict, verdictForError, verdictForStatus } from './retry.ts'
import { signatureHeader } from './signature.ts'

/** The `User-Agent` this package sends. */
export const USER_AGENT = 'Strutvane-Webhooks/0.1'

/**
 * What one attempt sends.
 *
 * @example
 * const request: AttemptRequest = { url, messageId: 'msg_…', timestamp: 1766916000, body, secrets: [current] }
 */
export interface AttemptRequest {
  readonly url: string
  readonly messageId: string
  /** Unix seconds, for `webhook-timestamp` (the moment of this attempt). */
  readonly timestamp: number
  /** The exact body, signed byte for byte. */
  readonly body: string
  /** The current secret first, then the previous one during a rotation overlap. */
  readonly secrets: readonly string[]
}

/** The client limits of an attempt (from `config/webhooks.ts`). */
export interface AttemptLimits {
  readonly timeoutMs: number
  readonly maxResponseBytes: number
  readonly allow: readonly string[]
}

/**
 * What came of an attempt.
 *
 * @example
 * if (result.verdict.kind === 'succeeded') …
 */
export interface AttemptResult {
  readonly verdict: AttemptVerdict
  readonly statusCode: number | undefined
}

/**
 * The headers of an attempt (Standard Webhooks 1.0.0 §"Webhook headers").
 *
 * @example
 * attemptHeaders(request)['webhook-signature'] // 'v1,…'
 */
export function attemptHeaders(request: AttemptRequest): Readonly<Record<string, string>> {
  return {
    'content-type': 'application/json',
    'user-agent': USER_AGENT,
    'webhook-id': request.messageId,
    'webhook-timestamp': String(request.timestamp),
    'webhook-signature': signatureHeader(
      request.secrets,
      request.messageId,
      request.timestamp,
      request.body,
    ),
  }
}

/**
 * Send one attempt and classify it. Never throws for network or HTTP failures: they become
 * verdicts (an unexpected error becomes `retry` with `send_failed`).
 *
 * @example
 * const result = await sendAttempt(http, request, { timeoutMs: 15_000, maxResponseBytes: 65_536, allow: [] }, Date.now())
 */
export async function sendAttempt(
  http: HttpClient,
  request: AttemptRequest,
  limits: AttemptLimits,
  now: number,
): Promise<AttemptResult> {
  let pending = http
    .withHeaders(attemptHeaders(request))
    .timeout(limits.timeoutMs)
    .maxBytes(limits.maxResponseBytes)
    .maxRedirects(0)
  if (limits.allow.length > 0) pending = pending.allow(limits.allow)
  try {
    const response = await pending.post(request.url, request.body)
    return {
      verdict: verdictForStatus(response.status, response.headers.get('retry-after'), now),
      statusCode: response.status,
    }
  } catch (error) {
    const code = (error as { readonly code?: unknown } | null)?.code
    return {
      verdict: verdictForError(typeof code === 'string' ? code : undefined),
      statusCode: undefined,
    }
  }
}
