/**
 * Endpoint secrets at rest.
 *
 * An HMAC secret must be usable again at every delivery, so it can't be hashed like a password:
 * it is **encrypted** with the app's encrypter (AES-256-GCM under `APP_KEY`, with key rotation
 * through `APP_PREVIOUS_KEYS`) and a purpose of its own, so a ciphertext copied from another
 * column or package never decrypts as an endpoint secret. A database dump alone reveals no
 * secret. The plain secret is returned once, when it is created or rotated, and never again.
 *
 * @module
 */
import type { Encrypter } from '@strutvane/framework'
import { isSecret } from './signature.ts'

/** The encrypter purpose of endpoint secrets. */
export const SECRET_PURPOSE = 'webhooks.endpoint-secret'

/**
 * Seals and opens endpoint secrets with the app's encrypter.
 *
 * @example
 * const box = new SecretBox(() => app.make(EncrypterToken))
 * const stored = box.seal(generateSecret())
 * box.open(stored) // 'whsec_…'
 */
export class SecretBox {
  readonly #encrypter: () => Encrypter

  constructor(encrypter: () => Encrypter) {
    this.#encrypter = encrypter
  }

  /**
   * The stored form of `secret`.
   *
   * @example
   * box.seal('whsec_…') // 'eyJ…' (ciphertext)
   */
  seal(secret: string): string {
    return this.#encrypter().encryptString(secret, { purpose: SECRET_PURPOSE })
  }

  /**
   * The secret in `stored`, or `undefined` when it can't be read (the key was rotated away, the
   * value was tampered with, or it is not a secret): the delivery then fails closed, and the
   * endpoint is disabled with `secret_unreadable` until its secret is rotated.
   *
   * @example
   * box.open(stored) // 'whsec_…' | undefined
   */
  open(stored: unknown): string | undefined {
    if (typeof stored !== 'string' || stored === '') return undefined
    try {
      const secret = this.#encrypter().decryptString(stored, { purpose: SECRET_PURPOSE })
      return isSecret(secret) ? secret : undefined
    } catch {
      return undefined
    }
  }
}
