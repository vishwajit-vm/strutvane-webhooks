/**
 * Verification of incoming Standard Webhooks requests (specification 1.0.0, read 2026-12-28).
 *
 * The checks run in this order, each failing closed:
 *
 * 1. **Headers well formed:** `webhook-id` 1–128 visible ASCII characters, `webhook-timestamp`
 *    1–12 digits, `webhook-signature` at most 4 096 characters and 10 entries.
 * 2. **Timestamp within the tolerance** (default 300 s, either side): an old captured request is
 *    refused even with a valid signature.
 * 3. **Body size:** `content-length` first, then counted while reading; over `maxBytes` → `413`,
 *    and the rest is never read (a slow or huge body can't hold the worker or its memory).
 * 4. **Signature:** HMAC-SHA256 over `id.timestamp.body` (the exact bytes), compared in constant
 *    time with every `v1` entry under every configured secret (rotation on the sender's side).
 * 5. **Replay:** the id is remembered only now, after the signature checked out; an id seen
 *    before is refused (`webhooks_replayed`).
 * 6. **JSON:** parsed only after all of the above, refusing `__proto__`, `constructor` and
 *    `prototype` keys and nesting deeper than 32 levels.
 *
 * Every signature and timestamp failure is the same `401 webhooks_signature_invalid`: which part
 * was wrong is never told to the sender (it would help forge one).
 *
 * @module
 */
import { WebhooksError } from '../errors.ts'
import { MAX_DEPTH } from '../payload.ts'
import { incomingSecrets } from '../settings.ts'
import { verifySignature } from '../signature.ts'
import type { ReceiptStore } from './receipts.ts'

/** The default timestamp tolerance, in seconds (either side of now). */
export const DEFAULT_TOLERANCE_SECONDS = 300

/** The default body limit, in bytes. */
export const DEFAULT_MAX_BYTES = 1_048_576

const ID = /^[\x21-\x7e]{1,128}$/
const TIMESTAMP = /^[0-9]{1,12}$/

/**
 * The verifier's settings.
 *
 * @example
 * createWebhookVerifier({ secrets: [process.env.BILLING_WEBHOOK_SECRET ?? ''], receipts })
 */
export interface VerifierOptions {
  /** 1 to 5 secrets (`whsec_` + base64). Several during a rotation on the sender's side. */
  readonly secrets: readonly string[]
  /** Seconds either side of now (1–3600). Default 300. */
  readonly toleranceSeconds?: number
  /** The largest body read (1 KiB–10 MiB). Default 1 MiB. */
  readonly maxBytes?: number
  /**
   * Remembers accepted ids (replay protection). Without one, a captured request can be replayed
   * within the tolerance: pass one in production (`verifiedWebhook` uses the database store).
   */
  readonly receipts?: ReceiptStore
  /** The receipt namespace (one per sender). Default `default`. */
  readonly source?: string
  /** The clock (epoch ms). Default `Date.now`. */
  readonly now?: () => number
}

/**
 * A verified webhook.
 *
 * @example
 * const { id, payload } = await verifier.verify(request)
 */
export interface VerifiedWebhook {
  readonly id: string
  /** Unix seconds, as sent. */
  readonly timestamp: number
  /** The exact body text that was signed. */
  readonly raw: string
  /** The body parsed as JSON (`unknown`: validate it like any input). */
  readonly payload: unknown
}

/**
 * Verifies incoming requests (see the module docs).
 *
 * @example
 * const verifier = createWebhookVerifier({ secrets: [secret] })
 * const webhook = await verifier.verify(request)
 */
export interface WebhookVerifier {
  /**
   * Verify `request` (its body is consumed).
   *
   * @throws WebhooksError `webhooks_signature_invalid` (401), `webhooks_payload_too_large`
   * (413), `webhooks_replayed` (409), `webhooks_invalid_payload` (400)
   */
  verify(request: Request): Promise<VerifiedWebhook>
  /** Forget an accepted id (a handler failed: the sender's retry must be accepted). */
  forget(id: string): Promise<void>
}

/**
 * Create a verifier.
 *
 * @throws WebhooksError `webhooks_invalid_config` for bad secrets or limits
 * @example
 * const verifier = createWebhookVerifier({ secrets: ['whsec_…'], receipts: new MemoryReceiptStore() })
 */
export function createWebhookVerifier(options: VerifierOptions): WebhookVerifier {
  const secrets = incomingSecrets(options.secrets, 'verifier secrets')
  const tolerance = bounded(
    options.toleranceSeconds,
    DEFAULT_TOLERANCE_SECONDS,
    1,
    3600,
    'toleranceSeconds',
  )
  const maxBytes = bounded(options.maxBytes, DEFAULT_MAX_BYTES, 1024, 10_485_760, 'maxBytes')
  const source = options.source ?? 'default'
  const now = options.now ?? Date.now
  const receipts = options.receipts
  return {
    async verify(request) {
      const id = request.headers.get('webhook-id') ?? ''
      const stamp = request.headers.get('webhook-timestamp') ?? ''
      const signature = request.headers.get('webhook-signature') ?? ''
      if (!ID.test(id) || !TIMESTAMP.test(stamp) || signature === '') throw unsigned()
      const timestamp = Number(stamp)
      const current = now()
      if (Math.abs(current / 1000 - timestamp) > tolerance) throw unsigned()
      const raw = await readCapped(request, maxBytes)
      if (!verifySignature(secrets, signature, id, timestamp, raw)) throw unsigned()
      // Kept a second longer than twice the tolerance: by then the timestamp check refuses the
      // message anyway, with no boundary instant where both checks would let it through.
      if (
        receipts !== undefined &&
        !(await receipts.remember(source, id, current + 2 * tolerance * 1000 + 1000, current))
      )
        throw new WebhooksError('webhooks_replayed')
      let payload: unknown
      try {
        payload = parseJson(raw.toString('utf8'))
      } catch (error) {
        await receipts?.forget(source, id)
        throw error
      }
      return { id, timestamp, raw: raw.toString('utf8'), payload }
    },
    async forget(id) {
      await receipts?.forget(source, id)
    },
  }
}

function unsigned(): WebhooksError {
  return new WebhooksError('webhooks_signature_invalid')
}

function bounded(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
  name: string,
): number {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value < min || value > max)
    throw new WebhooksError('webhooks_invalid_config', {
      message: `The verifier's ${name} must be a whole number from ${min} to ${max}.`,
    })
  return value
}

/**
 * The body as bytes, at most `maxBytes`: a declared `content-length` over the limit is refused
 * before reading, and the stream is cancelled as soon as the count passes it.
 *
 * @throws WebhooksError `webhooks_payload_too_large`
 * @example
 * const raw = await readCapped(request, 1_048_576)
 */
export async function readCapped(request: Request, maxBytes: number): Promise<Buffer> {
  const tooLarge = (): WebhooksError =>
    new WebhooksError('webhooks_payload_too_large', {
      message: `The webhook body is larger than ${maxBytes} bytes.`,
    })
  const declared = request.headers.get('content-length')
  if (declared !== null && (!/^\d{1,15}$/.test(declared) || Number(declared) > maxBytes))
    throw tooLarge()
  if (request.body === null) return Buffer.alloc(0)
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw tooLarge()
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks)
}

/**
 * Parse JSON, refusing prototype keys and nesting deeper than 32 levels.
 *
 * @throws WebhooksError `webhooks_invalid_payload`
 * @example
 * parseJson('{"type":"invoice.paid"}')
 */
export function parseJson(text: string): unknown {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new WebhooksError('webhooks_invalid_payload')
  }
  check(value, 0)
  return value
}

function check(value: unknown, depth: number): void {
  if (typeof value !== 'object' || value === null) return
  if (depth >= MAX_DEPTH) throw new WebhooksError('webhooks_invalid_payload')
  if (Array.isArray(value)) {
    for (const item of value) check(item, depth + 1)
    return
  }
  for (const key of Object.keys(value)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype')
      throw new WebhooksError('webhooks_invalid_payload')
    check((value as Readonly<Record<string, unknown>>)[key], depth + 1)
  }
}
