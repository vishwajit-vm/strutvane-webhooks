/**
 * One delivery attempt over HTTP: check the target, sign, send through the framework's
 * SSRF-guarded client, and turn the result into a verdict (`retry.ts`).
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
 * **The package's own rules run on every attempt too**, whichever client sends (its own, or one
 * the app bound to `WebhookHttpClientToken`): `checkTarget` (ports, the app's own host,
 * single-label and internal names, refused literals; `client.ts`), then `maxRedirects(0)` and
 * `endpoints.allow` on the request.
 *
 * **The whole attempt is bounded by `timeoutMs`** (DNS, connect, TLS and the response): the
 * framework's deadline does not cover a resolver that never answers (gap 13), so the attempt also
 * races a timer of its own and records `timeout` when it fires. The package's own resolver gives
 * up after at most a third of the deadline, so with its own client nothing is sent after an
 * attempt was recorded as timed out; an app-bound client's resolver is the app's to bound.
 *
 * @module
 */
import type { HttpClient } from '@strutvane/framework'
import { checkTarget, RefusedAddressError } from './client.ts'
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

/** The client limits and rules of an attempt (from `config/webhooks.ts` and `APP_URL`). */
export interface AttemptLimits {
  /** The whole attempt: DNS, connect, TLS and the response. */
  readonly timeoutMs: number
  readonly maxResponseBytes: number
  readonly allow: readonly string[]
  /** `endpoints.ports`: any other port fails with `invalid_url` before anything is sent. */
  readonly ports: readonly number[]
  /** The host of `APP_URL`: refused (`ssrf_blocked`) unless `allow` lists it. */
  readonly appHost?: string | undefined
  /** `endpoints.allowHttp` (absent: `false`): an `http:` URL fails with `invalid_url` without it. */
  readonly allowHttp?: boolean
  /** `endpoints.allowIpLiterals` (absent: `false`): an IP literal is `ssrf_blocked` without it. */
  readonly allowIpLiterals?: boolean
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
 * const result = await sendAttempt(http, request, { timeoutMs: 15_000, maxResponseBytes: 1_048_576, allow: [], ports: [443] }, Date.now())
 */
export async function sendAttempt(
  http: HttpClient,
  request: AttemptRequest,
  limits: AttemptLimits,
  now: number,
): Promise<AttemptResult> {
  const refused = checkTarget(request.url, limits)
  if (refused !== undefined) return { verdict: verdictForError(refused), statusCode: undefined }
  let pending = http
    .withHeaders(attemptHeaders(request))
    .timeout(limits.timeoutMs)
    .maxBytes(limits.maxResponseBytes)
    .maxRedirects(0)
  if (limits.allow.length > 0) pending = pending.allow(limits.allow)
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new AttemptTimeout()), limits.timeoutMs)
  })
  const sent = pending.post(request.url, request.body)
  // When the deadline wins, the client's own promise still settles later: never unhandled.
  sent.catch(() => undefined)
  try {
    const response = await Promise.race([sent, deadline])
    return {
      verdict: verdictForStatus(response.status, response.headers.get('retry-after'), now),
      statusCode: response.status,
    }
  } catch (error) {
    return { verdict: verdictForError(errorCode(error)), statusCode: undefined }
  } finally {
    clearTimeout(timer)
  }
}

/** The attempt's own deadline passed (see the module docs). */
class AttemptTimeout extends Error {
  readonly code = 'timeout'
}

/**
 * The client's error code; a refused DNS answer (`dns_failed` caused by the package's guard) is
 * `ssrf_blocked`, like any other blocked address.
 */
function errorCode(error: unknown): string | undefined {
  const fields = error as { readonly code?: unknown; readonly cause?: unknown } | null
  if (fields?.code === 'dns_failed' && fields.cause instanceof RefusedAddressError)
    return 'ssrf_blocked'
  return typeof fields?.code === 'string' ? fields.code : undefined
}
