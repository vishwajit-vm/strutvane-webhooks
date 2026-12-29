/**
 * Replay protection for incoming webhooks: a store of message ids already accepted.
 *
 * A captured request replayed inside the timestamp tolerance has a valid signature; only
 * remembering its `webhook-id` stops it. An id is remembered for twice the tolerance (after that
 * its timestamp is refused anyway), and only **after** its signature checked out, so unsigned
 * junk can't fill the store or block a real message's id.
 *
 * @module
 */
import { type SqlFragment, sql } from '@strutvane/framework/database'
import { isUniqueViolationOn } from '../errors.ts'
import { RECEIPT_INDEX, RECEIPTS_TABLE } from '../names.ts'
import { hasTable, rowModel, runStatement } from '../orm.ts'

/**
 * Where accepted message ids are kept.
 *
 * @example
 * if (!(await receipts.remember('billing', id, Date.now() + 600_000, Date.now()))) …replayed
 */
export interface ReceiptStore {
  /**
   * Record `id` for `source` until `expiresAt` (epoch ms). `false` when it is already recorded
   * and not yet expired: a replay. Atomic: of two concurrent calls with one id, one gets `true`.
   */
  remember(source: string, id: string, expiresAt: number, now: number): Promise<boolean>
  /** Forget `id` (the handler failed, so the sender's retry must be accepted). */
  forget(source: string, id: string): Promise<void>
  /** Drop expired ids. The number dropped. */
  prune(now: number): Promise<number>
}

/**
 * An in-memory store: for tests and single-process apps. It does not survive a restart and is
 * not shared between processes; production apps use {@link DatabaseReceiptStore}.
 *
 * @example
 * const receipts = new MemoryReceiptStore()
 */
export class MemoryReceiptStore implements ReceiptStore {
  readonly #ids = new Map<string, number>()
  readonly #max: number

  /** @param max the most ids kept (the oldest expiring go first when full). Default 100 000. */
  constructor(max = 100_000) {
    this.#max = max
  }

  async remember(source: string, id: string, expiresAt: number, now: number): Promise<boolean> {
    const key = `${source}\u0000${id}`
    const until = this.#ids.get(key)
    if (until !== undefined && until > now) return false
    if (this.#ids.size >= this.#max) await this.prune(now)
    if (this.#ids.size >= this.#max) {
      const oldest = this.#ids.keys().next().value
      if (oldest !== undefined) this.#ids.delete(oldest)
    }
    this.#ids.delete(key)
    this.#ids.set(key, expiresAt)
    return true
  }

  async forget(source: string, id: string): Promise<void> {
    this.#ids.delete(`${source}\u0000${id}`)
  }

  async prune(now: number): Promise<number> {
    let dropped = 0
    for (const [key, until] of this.#ids)
      if (until <= now) {
        this.#ids.delete(key)
        dropped += 1
      }
    return dropped
  }
}

/**
 * The database store (`webhook_receipts`, one global table: a message id is the sender's, not a
 * team's). The unique `(source, message_id)` index makes `remember` atomic on every engine.
 *
 * @example
 * const receipts = new DatabaseReceiptStore()
 */
export class DatabaseReceiptStore implements ReceiptStore {
  /** Has `webhook_receipts` been migrated? */
  installed(): boolean {
    return hasTable(rowModel(RECEIPTS_TABLE))
  }

  async remember(source: string, id: string, expiresAt: number, now: number): Promise<boolean> {
    const model = rowModel(RECEIPTS_TABLE)
    try {
      // Its own (nested) transaction: a SAVEPOINT when the app runs the route inside one, so the
      // unique violation of a replay doesn't abort the app's transaction on PostgreSQL.
      await model.transaction(() =>
        model.forceCreate({ source, message_id: id, expires_at: expiresAt }),
      )
      return true
    } catch (error) {
      if (!isUniqueViolationOn(error, RECEIPT_INDEX)) throw error
    }
    // Recorded before: take it over only if it expired (atomically, so one caller wins).
    const result = await runStatement(
      model,
      'webhooks: reuse an expired receipt',
      sql`UPDATE ${sql.id(RECEIPTS_TABLE)} SET ${sql.id('expires_at')} = ${expiresAt} WHERE ${key(source, id)} AND ${sql.id('expires_at')} <= ${now}`,
      {},
    )
    return result.rowsAffected === 1
  }

  async forget(source: string, id: string): Promise<void> {
    await runStatement(
      rowModel(RECEIPTS_TABLE),
      'webhooks: forget a receipt',
      sql`DELETE FROM ${sql.id(RECEIPTS_TABLE)} WHERE ${key(source, id)}`,
      {},
    )
  }

  async prune(now: number): Promise<number> {
    const result = await runStatement(
      rowModel(RECEIPTS_TABLE),
      'webhooks: prune expired receipts',
      sql`DELETE FROM ${sql.id(RECEIPTS_TABLE)} WHERE ${sql.id('expires_at')} <= ${now}`,
      {},
    )
    return result.rowsAffected
  }
}

function key(source: string, id: string): SqlFragment {
  return sql`${sql.id('source')} = ${source} AND ${sql.id('message_id')} = ${id}`
}
