/**
 * Endpoint secrets at rest.
 *
 * An HMAC secret must be usable again at every delivery, so it can't be hashed like a password:
 * it is **encrypted** with the app's encrypter (AES-256-GCM under `APP_KEY`, with key rotation
 * through `APP_PREVIOUS_KEYS`) under a purpose bound to the endpoint,
 * `webhooks.endpoint-secret:<endpoint uuid>` (RFC-0035 §5.3). So a ciphertext copied from another
 * column, another package or **another endpoint's row** never decrypts as this endpoint's secret.
 * A database dump alone reveals no secret. The plain secret is returned once, when it is created
 * or rotated, and never again.
 *
 * After an `APP_KEY` rotation the old key keeps opening the values (the framework's keyring)
 * until `node strut webhooks:reseal` has sealed them all again with the current key.
 *
 * @module
 */
import type { Encrypter } from '@strutvane/framework'
import { UUID } from './names.ts'
import { isSecret } from './signature.ts'

/** The encrypter purpose of endpoint secrets, before the endpoint's uuid. */
export const SECRET_PURPOSE = 'webhooks.endpoint-secret'

/**
 * The purpose an endpoint's secrets are sealed under: {@link SECRET_PURPOSE}, a colon and the
 * endpoint's uuid (lower case).
 *
 * @throws TypeError when `endpointUuid` is not a UUID
 * @example
 * secretPurpose('0193b2a4-c0de-7000-8000-00000000000a') // 'webhooks.endpoint-secret:0193b2a4-…'
 */
export function secretPurpose(endpointUuid: string): string {
  if (!UUID.test(endpointUuid))
    throw new TypeError('An endpoint secret is sealed for an endpoint uuid (a UUID).')
  return `${SECRET_PURPOSE}:${endpointUuid.toLowerCase()}`
}

/**
 * Seals and opens endpoint secrets with the app's encrypter, each bound to its endpoint.
 *
 * @example
 * const box = new SecretBox(() => app.make(EncrypterToken))
 * const stored = box.seal(generateSecret(), endpoint.uuid)
 * box.open(stored, endpoint.uuid) // 'whsec_…'
 */
export class SecretBox {
  readonly #encrypter: () => Encrypter

  constructor(encrypter: () => Encrypter) {
    this.#encrypter = encrypter
  }

  /**
   * The stored form of `secret` for the endpoint `endpointUuid` (always under the current key).
   *
   * @throws TypeError when `endpointUuid` is not a UUID
   * @example
   * box.seal('whsec_…', endpoint.uuid) // 'eyJ…' (ciphertext)
   */
  seal(secret: string, endpointUuid: string): string {
    return this.#encrypter().encryptString(secret, { purpose: secretPurpose(endpointUuid) })
  }

  /**
   * The secret in `stored` for the endpoint `endpointUuid`, or `undefined` when it can't be read
   * (the key was rotated away, the value was tampered with or belongs to another endpoint, or it
   * is not a secret): the delivery then fails closed and is retried, and the endpoint is disabled
   * with `secret_unreadable` at the failure threshold until its secret is rotated.
   *
   * @example
   * box.open(stored, endpoint.uuid) // 'whsec_…' | undefined
   */
  open(stored: unknown, endpointUuid: string): string | undefined {
    if (typeof stored !== 'string' || stored === '' || !UUID.test(endpointUuid)) return undefined
    try {
      const secret = this.#encrypter().decryptString(stored, {
        purpose: secretPurpose(endpointUuid),
      })
      return isSecret(secret) ? secret : undefined
    } catch {
      return undefined
    }
  }
}
