/**
 * Standard Webhooks signatures (specification 1.0.0, read 2026-12-28:
 * https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md).
 *
 * - **Secrets** are `whsec_` + base64 of 24–64 random bytes; the HMAC key is the decoded bytes.
 * - **Signed content** is `<webhook-id>.<webhook-timestamp>.<body>` (the exact body bytes).
 * - **Signatures** are `v1,<base64 HMAC-SHA256>`; the `webhook-signature` header is a
 *   space-delimited list, so a sender can sign with an old and a new secret during a rotation.
 *
 * Verification compares digests with `crypto.timingSafeEqual` on equal-length buffers and checks
 * every secret against every entry (no early exit that would tell an attacker which part matched).
 *
 * @module
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

/** The secret prefix the specification defines for symmetric secrets. */
export const SECRET_PREFIX = 'whsec_'

/** Bytes of randomness in a secret this package generates (the spec allows 24 to 64). */
export const SECRET_BYTES = 32

/** The fewest and most key bytes a secret may have. */
export const MIN_SECRET_BYTES = 24
export const MAX_SECRET_BYTES = 64

/** The longest `webhook-signature` header read, in characters. */
export const MAX_SIGNATURE_HEADER = 4096

/** The most signature entries read from one header. */
export const MAX_SIGNATURES = 10

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/

/**
 * A new secret: `whsec_` + base64 of {@link SECRET_BYTES} random bytes.
 *
 * @example
 * const secret = generateSecret() // 'whsec_…'
 */
export function generateSecret(): string {
  return SECRET_PREFIX + randomBytes(SECRET_BYTES).toString('base64')
}

/**
 * The HMAC key of a secret, or `undefined` when it is not `whsec_` + base64 of 24–64 bytes.
 *
 * @example
 * secretKey(generateSecret())?.length // 32
 */
export function secretKey(secret: unknown): Buffer | undefined {
  if (typeof secret !== 'string' || !secret.startsWith(SECRET_PREFIX)) return undefined
  const encoded = secret.slice(SECRET_PREFIX.length)
  if (encoded.length === 0 || encoded.length > 128 || !BASE64.test(encoded)) return undefined
  const key = Buffer.from(encoded, 'base64')
  // Round-trip check: Node's decoder ignores stray characters, the pattern above does not.
  if (key.toString('base64').replace(/=+$/, '') !== encoded.replace(/=+$/, '')) return undefined
  return key.length >= MIN_SECRET_BYTES && key.length <= MAX_SECRET_BYTES ? key : undefined
}

/**
 * Is `secret` a usable secret (see {@link secretKey})?
 *
 * @example
 * isSecret('whsec_abc') // false: too short
 */
export function isSecret(secret: unknown): secret is string {
  return secretKey(secret) !== undefined
}

function digest(key: Buffer, id: string, timestamp: number, body: string | Uint8Array): Buffer {
  const hmac = createHmac('sha256', key)
  hmac.update(`${id}.${timestamp}.`)
  hmac.update(body)
  return hmac.digest()
}

/**
 * One `v1,<base64>` signature of `body` for `id` and `timestamp` (Unix seconds).
 *
 * @throws TypeError when `secret` is not a valid secret
 * @example
 * sign(secret, 'msg_…', 1766900000, '{"type":"invoice.paid"}') // 'v1,…'
 */
export function sign(
  secret: string,
  id: string,
  timestamp: number,
  body: string | Uint8Array,
): string {
  const key = secretKey(secret)
  if (key === undefined) throw new TypeError('A webhook secret must be whsec_ + base64.')
  return `v1,${digest(key, id, timestamp, body).toString('base64')}`
}

/**
 * The `webhook-signature` header for every secret given (current first), space-delimited.
 *
 * @example
 * signatureHeader([current, previous], id, timestamp, body) // 'v1,… v1,…'
 */
export function signatureHeader(
  secrets: readonly string[],
  id: string,
  timestamp: number,
  body: string | Uint8Array,
): string {
  return secrets.map((secret) => sign(secret, id, timestamp, body)).join(' ')
}

/**
 * The `v1` digests in a `webhook-signature` header (other versions ignored), or `undefined` when
 * the header is too long, has too many entries, or an entry is malformed.
 *
 * @example
 * parseSignatures('v1,abc= v2a,xyz=')?.length // 1
 */
export function parseSignatures(header: string): readonly Buffer[] | undefined {
  if (header.length === 0 || header.length > MAX_SIGNATURE_HEADER) return undefined
  const entries = header.split(' ').filter((entry) => entry !== '')
  if (entries.length === 0 || entries.length > MAX_SIGNATURES) return undefined
  const out: Buffer[] = []
  for (const entry of entries) {
    const comma = entry.indexOf(',')
    if (comma <= 0) return undefined
    const version = entry.slice(0, comma)
    const value = entry.slice(comma + 1)
    if (!/^v[0-9][a-z0-9]{0,7}$/.test(version) || !BASE64.test(value)) return undefined
    if (version === 'v1') out.push(Buffer.from(value, 'base64'))
  }
  return out
}

/**
 * Does any `v1` signature in `header` match `body` under any of `secrets`? Constant time per
 * comparison; every pair is checked.
 *
 * @example
 * verifySignature([secret], header, id, timestamp, body) // true
 */
export function verifySignature(
  secrets: readonly string[],
  header: string,
  id: string,
  timestamp: number,
  body: string | Uint8Array,
): boolean {
  const given = parseSignatures(header)
  if (given === undefined) return false
  let matched = false
  for (const secret of secrets) {
    const key = secretKey(secret)
    if (key === undefined) continue
    const expected = digest(key, id, timestamp, body)
    for (const signature of given) {
      // Equal lengths only: timingSafeEqual throws otherwise, and a digest has a fixed length.
      if (signature.length === expected.length && timingSafeEqual(signature, expected))
        matched = true
    }
  }
  return matched
}
