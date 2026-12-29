/**
 * The webhook tables, read and changed for the current tenant.
 *
 * Reads and inserts go through the ORM (tenant scope, row-level security on PostgreSQL). State
 * changes are conditional, atomic `UPDATE`s (see `orm.ts` for why): a delivery is claimed with
 * `status = 'pending' AND next_attempt_at <= now` (or an expired claim), and finished with
 * `status = 'sending' AND attempts = <the claimed attempt>`, so two workers, a redelivered job and
 * the retry sweep never send the same attempt twice, and a worker whose claim expired can't
 * overwrite the result of the one that took over.
 *
 * An endpoint is enabled while `disabled_reason` is NULL: one column, so "enabled" and "why it is
 * disabled" can never disagree.
 *
 * @module
 */
import { type SqlFragment, sql } from '@strutvane/framework/database'
import { isTransientConflict, isUniqueViolationOn, WebhooksError } from './errors.ts'
import {
  ATTEMPT_NUMBER_INDEX,
  ATTEMPTS_TABLE,
  DELIVERIES_TABLE,
  DELIVERY_MESSAGE_INDEX,
  ENDPOINT_SLOT_INDEX,
  ENDPOINTS_TABLE,
  publicId,
  TENANT_KEY_INDEX,
  TENANTS_TABLE,
} from './names.ts'
import {
  hasTable,
  type ModelRow,
  numberValue,
  type RowModel,
  type RowQuery,
  rowModel,
  runStatement,
  tenantColumnOf,
  tenantCondition,
  textValue,
} from './orm.ts'
import type { AttemptError, DisableReason } from './retry.ts'

/** A delivery's status. */
export type DeliveryStatus = 'pending' | 'sending' | 'succeeded' | 'failed' | 'cancelled'

/** Every delivery status (for query validation). */
export const DELIVERY_STATUSES: readonly DeliveryStatus[] = Object.freeze([
  'pending',
  'sending',
  'succeeded',
  'failed',
  'cancelled',
])

/**
 * The most enabled endpoints read when fanning an event out (a safety bound well above any sane
 * `maxPerTenant`, which allows at most 1,000).
 */
export const SUBSCRIBED_SCAN_LIMIT = 1000

/** An attempt's outcome. */
export type AttemptOutcome = 'succeeded' | 'failed'

/**
 * An endpoint row, typed. `secret` and `previousSecret` are the encrypted forms.
 *
 * @example
 * const enabled = endpoint.disabledReason === undefined
 */
export interface StoredEndpoint {
  readonly id: string
  /** The public id (UUIDv7), also the purpose of its sealed secrets. */
  readonly uuid: string
  readonly url: string
  readonly description: string
  readonly events: readonly string[]
  readonly secret: string
  readonly previousSecret: string | undefined
  readonly previousSecretUntil: number | undefined
  readonly disabledReason: DisableReason | undefined
  readonly consecutiveFailures: number
  readonly lastSuccessAt: number | undefined
  readonly lastFailureAt: number | undefined
  readonly createdAt: number
  readonly updatedAt: number
}

/**
 * A delivery row, typed.
 *
 * @example
 * delivery.status // 'pending'
 */
export interface StoredDelivery {
  readonly id: string
  /** The public id (UUIDv7): the id in every URL. */
  readonly uuid: string
  readonly endpointId: string
  readonly event: string
  readonly messageId: string
  /** The signed body; `''` once nulled after `payloadRetentionDays`. */
  readonly payload: string
  readonly status: DeliveryStatus
  readonly attempts: number
  /**
   * The attempt count when the current series began: 0, or the count at the last manual retry
   * (which grants a new series of `maxAttempts`, RFC-0035 §8).
   */
  readonly seriesStart: number
  readonly nextAttemptAt: number | undefined
  readonly claimedUntil: number | undefined
  readonly lastStatus: number | undefined
  readonly lastError: string | undefined
  readonly createdAt: number
  readonly finishedAt: number | undefined
}

/**
 * An attempt row, typed (no response body is ever stored).
 *
 * @example
 * attempt.statusCode // 204
 */
export interface StoredAttempt {
  readonly id: string
  readonly deliveryId: string
  readonly attempt: number
  readonly startedAt: number
  readonly durationMs: number
  readonly statusCode: number | undefined
  readonly outcome: AttemptOutcome
  readonly error: string | undefined
}

/**
 * What one prune of a tenant did.
 *
 * @example
 * const { deliveries, payloads } = await store.prune(before, payloadBefore)
 */
export interface PruneResult {
  /** Finished deliveries deleted (with their attempts). */
  readonly deliveries: number
  /** Finished deliveries whose payload was nulled. */
  readonly payloads: number
}

/** One page of rows, newest first. */
export interface Page<T> {
  readonly data: readonly T[]
  readonly nextCursor: string | null
}

/** The columns an endpoint update may change. */
export interface EndpointChanges {
  readonly url?: string
  readonly description?: string
  readonly events?: readonly string[]
  readonly secret?: string
  readonly previous_secret?: string | null
  readonly previous_secret_until?: number | null
  readonly disabled_reason?: DisableReason | null
  readonly consecutive_failures?: number
}

/** What finishing an attempt writes to its delivery. */
export interface DeliveryResult {
  readonly status: 'pending' | 'succeeded' | 'failed' | 'cancelled'
  readonly nextAttemptAt: number | null
  readonly lastStatus: number | null
  readonly lastError: AttemptError | null
  readonly finishedAt: number | null
}

/**
 * The store (see the module docs). Every method works in the current tenant (the ORM's scope and
 * the explicit condition of the direct statements).
 *
 * @example
 * const store = new WebhookStore({ tenant: () => currentTenant() })
 * await store.findEndpoint('3')
 */
export class WebhookStore {
  readonly #tenant: () => string | undefined

  constructor(options: { readonly tenant: () => string | undefined }) {
    this.#tenant = options.tenant
  }

  get #endpoints(): RowModel {
    return rowModel(ENDPOINTS_TABLE)
  }

  get #deliveries(): RowModel {
    return rowModel(DELIVERIES_TABLE)
  }

  get #attempts(): RowModel {
    return rowModel(ATTEMPTS_TABLE)
  }

  /**
   * Have the webhook tables been migrated (are they in the app's schema snapshot)?
   *
   * @example
   * if (!store.installed()) throw new WebhooksError('webhooks_unavailable')
   */
  installed(): boolean {
    return hasTable(this.#endpoints) && hasTable(this.#deliveries) && hasTable(this.#attempts)
  }

  /**
   * Does the endpoints table carry a tenant column? (In a tenancy app it must: the provider
   * refuses to serve otherwise.)
   *
   * @example
   * store.tenantScoped() // true in a tenancy app migrated with tenancy on
   */
  tenantScoped(): boolean {
    for (const model of [this.#endpoints, this.#deliveries, this.#attempts]) {
      let found = false
      for (const [, column] of model.info().columns) if (column.tenant === true) found = true
      if (!found) return false
    }
    return true
  }

  /** Run `work` in one transaction on the app's connection. */
  transaction<T>(work: () => Promise<T>): Promise<T> {
    return this.#endpoints.transaction(work)
  }

  /**
   * Is a transaction open on the app's connection right now? The package switches tenants
   * (`runWithTenant`) only while none is: a transaction begun in one tenant must not run another
   * tenant's statements (RFC-0035 §3).
   */
  inTransaction(): boolean {
    return this.#endpoints.connection().inTransaction()
  }

  // ---- endpoints --------------------------------------------------------------------------

  /** How many endpoints the tenant has. */
  countEndpoints(): Promise<number> {
    return this.#endpoints.query().count()
  }

  /** The endpoint slots the tenant uses (see {@link insertEndpoint}). */
  async usedSlots(): Promise<number[]> {
    // Only the slot column: the rows also hold the sealed secrets.
    const model = this.#endpoints
    const tenant = tenantCondition(model, this.#tenant())
    const result = await runStatement(
      model,
      'webhooks: read the used endpoint slots',
      sql`SELECT ${sql.id('slot')} FROM ${sql.id(ENDPOINTS_TABLE)} WHERE ${tenant.where}1 = 1`,
      tenant.options,
    )
    return result.rows.map((row) => numberValue(row['slot']) ?? 0)
  }

  /**
   * Insert an endpoint (already validated, secret already sealed) in `slot`. `undefined` when
   * another request took that slot first: the unique `(tenant, slot)` index is what makes the
   * endpoint cap hold under concurrent creates, on every engine. The insert runs in a nested
   * transaction, so the violation doesn't abort an outer one on PostgreSQL.
   */
  async insertEndpoint(values: {
    readonly uuid: string
    readonly url: string
    readonly description: string
    readonly events: readonly string[]
    readonly secret: string
    readonly slot: number
    readonly now: number
  }): Promise<StoredEndpoint | undefined> {
    let row: ModelRow
    try {
      row = await this.transaction(() =>
        this.#endpoints.forceCreate({
          uuid: values.uuid,
          url: values.url,
          description: values.description,
          events: JSON.stringify(values.events),
          secret: values.secret,
          previous_secret: null,
          previous_secret_until: null,
          disabled_reason: null,
          consecutive_failures: 0,
          last_success_at: null,
          last_failure_at: null,
          registered_at: values.now,
          changed_at: values.now,
          last_ping_at: null,
          slot: values.slot,
        }),
      )
    } catch (error) {
      // Only the slot index settles the race; any other duplicate (the uuid) is a real error.
      if (isUniqueViolationOn(error, ENDPOINT_SLOT_INDEX, tenantColumnSafe(this.#endpoints)))
        return undefined
      throw error
    }
    return toEndpoint(row)
  }

  // ---- the tenant list ----------------------------------------------------------------------

  /** Has `webhook_tenants` been migrated? */
  tenantListInstalled(): boolean {
    return hasTable(rowModel(TENANTS_TABLE))
  }

  /**
   * Record that `tenant` has endpoints (idempotent). Rows are never removed: a tenant without
   * work costs the commands two cheap queries, and removing could race with a new endpoint.
   */
  async rememberTenant(tenant: string, now: number): Promise<void> {
    const model = rowModel(TENANTS_TABLE)
    try {
      await model.transaction(() =>
        model.forceCreate({ tenant_key: tenant, registered_at: now, next_due_at: null }),
      )
    } catch (error) {
      if (!isUniqueViolationOn(error, TENANT_KEY_INDEX)) throw error
    }
  }

  /**
   * Every tenant recorded by {@link rememberTenant}, in a stable order (oldest first), so a
   * maintenance run that stopped can go on with `--resume-after`.
   */
  async tenants(): Promise<string[]> {
    const rows = await rowModel(TENANTS_TABLE).query().orderBy('id', 'asc').get()
    return rows.map((row) => textValue(row['tenant_key']) ?? '').filter((key) => key !== '')
  }

  /**
   * The tenants with work due by `now` (`next_due_at <= now`), oldest first: the only ones
   * `webhooks:retry` visits without `--tenant`.
   */
  async dueTenants(now: number): Promise<string[]> {
    const rows = await rowModel(TENANTS_TABLE)
      .query()
      .whereNotNull('next_due_at')
      .where('next_due_at', '<=', now)
      .orderBy('id', 'asc')
      .get()
    return rows.map((row) => textValue(row['tenant_key']) ?? '').filter((key) => key !== '')
  }

  /**
   * Note that the current tenant has a delivery due at `due`: its `next_due_at` becomes the
   * earlier of the two (RFC-0035 §4). Call it in the same transaction as the write that made the
   * delivery due (an insert, a reschedule, a deferral), so the mark and the delivery commit
   * together. Nothing to do without a tenant (no tenancy) or before the table exists.
   */
  async markDue(due: number): Promise<void> {
    const tenant = this.#tenant()
    if (tenant === undefined || !this.tenantListInstalled()) return
    const model = rowModel(TENANTS_TABLE)
    const column = sql.id('next_due_at')
    await runStatement(
      model,
      'webhooks: note when the tenant has a delivery due',
      sql`UPDATE ${sql.id(TENANTS_TABLE)} SET ${column} = CASE WHEN ${column} IS NULL OR ${column} > ${due} THEN ${due} ELSE ${column} END WHERE ${sql.id('tenant_key')} = ${tenant}`,
      { tenantId: tenant },
    )
  }

  /**
   * After a sweep: set the current tenant's `next_due_at` to its earliest remaining due time (a
   * pending delivery's next attempt, or a live claim's end, after which another worker may take
   * it over), or clear it when nothing is pending or in flight. The tenant row is locked first
   * (a no-op `UPDATE`), and the earliest time is read after the lock: a delivery written before
   * the lock has committed and is counted, and one written after it waits for this transaction,
   * then lowers the mark again (`markDue`). So a due delivery is never left unmarked.
   */
  async settleDue(): Promise<number | undefined> {
    const tenant = this.#tenant()
    if (tenant === undefined || !this.tenantListInstalled()) return undefined
    const list = rowModel(TENANTS_TABLE)
    const deliveries = this.#deliveries
    const scope = tenantCondition(deliveries, tenant)
    const mark = sql.id('next_due_at')
    const key = sql`${sql.id('tenant_key')} = ${tenant}`
    return this.transaction(async () => {
      await runStatement(
        list,
        'webhooks: lock the tenant’s due mark',
        sql`UPDATE ${sql.id(TENANTS_TABLE)} SET ${mark} = ${mark} WHERE ${key}`,
        scope.options,
      )
      const earliest = await runStatement(
        deliveries,
        'webhooks: read the tenant’s earliest due delivery',
        sql`SELECT MIN(${sql.id('next_attempt_at')}) AS ${sql.id('pending')} FROM ${sql.id(DELIVERIES_TABLE)} WHERE ${scope.where}${sql.id('status')} = ${'pending'}`,
        scope.options,
      )
      const claimed = await runStatement(
        deliveries,
        'webhooks: read the tenant’s earliest claim end',
        sql`SELECT MIN(${sql.id('claimed_until')}) AS ${sql.id('sending')} FROM ${sql.id(DELIVERIES_TABLE)} WHERE ${scope.where}${sql.id('status')} = ${'sending'}`,
        scope.options,
      )
      const times = [
        numberValue(earliest.rows[0]?.['pending']),
        numberValue(claimed.rows[0]?.['sending']),
      ].filter((time): time is number => time !== undefined)
      const next = times.length === 0 ? undefined : Math.min(...times)
      await runStatement(
        list,
        'webhooks: set the tenant’s due mark after a sweep',
        sql`UPDATE ${sql.id(TENANTS_TABLE)} SET ${mark} = ${next ?? null} WHERE ${key}`,
        scope.options,
      )
      return next
    })
  }

  /** One endpoint of the tenant by its public id (a UUID), or `undefined`. */
  async findEndpointByUuid(uuid: string): Promise<StoredEndpoint | undefined> {
    const key = publicId(uuid)
    if (key === undefined) return undefined
    const row = await this.#endpoints.query().where('uuid', key).first()
    return row === undefined ? undefined : toEndpoint(row)
  }

  /**
   * The public ids of the tenant's endpoints with these internal ids (for delivery views, which
   * name their endpoint by its public id). One query, whatever the number of ids.
   */
  async endpointUuids(ids: readonly string[]): Promise<Map<string, string>> {
    const keys = [...new Set(ids)].map(idNumber).filter((key) => key !== undefined)
    const found = new Map<string, string>()
    if (keys.length === 0) return found
    const rows = await this.#endpoints.query().whereIn('id', keys).get()
    for (const row of rows) found.set(String(row['id']), String(row['uuid'] ?? ''))
    return found
  }

  /** One endpoint of the tenant by its internal id, or `undefined`. */
  async findEndpoint(id: string): Promise<StoredEndpoint | undefined> {
    const key = idNumber(id)
    if (key === undefined) return undefined
    const row = await this.#endpoints.query().where('id', key).first()
    return row === undefined ? undefined : toEndpoint(row)
  }

  /** A page of the tenant's endpoints, newest first. */
  async pageEndpoints(cursor: string | undefined, limit: number): Promise<Page<StoredEndpoint>> {
    let query: RowQuery = this.#endpoints.query()
    if (cursor !== undefined) query = query.where('id', '<', await anchor(this.#endpoints, cursor))
    const rows = await query
      .orderBy('id', 'desc')
      .limit(limit + 1)
      .get()
    return page(rows, limit, toEndpoint)
  }

  /**
   * The tenant's enabled endpoints subscribed to `event`. Read whole (bounded by
   * {@link SUBSCRIBED_SCAN_LIMIT}) and filtered here, so the event filter runs before any limit:
   * an endpoint is never skipped because the team has more endpoints than the current cap (a
   * lowered `maxPerTenant`, or a creation race).
   */
  async subscribed(event: string): Promise<StoredEndpoint[]> {
    const rows = await this.#endpoints
      .query()
      .whereNull('disabled_reason')
      .orderBy('id', 'asc')
      .limit(SUBSCRIBED_SCAN_LIMIT)
      .get()
    return rows.map(toEndpoint).filter((endpoint) => endpoint.events.includes(event))
  }

  /**
   * Every event the tenant's enabled endpoints subscribe to: the event-bus bridge's per-process
   * cache reads this once per tenant and TTL, so an event no endpoint wants costs no query per
   * emit. Only the `events` column is read (the rows also hold the sealed secrets).
   */
  async subscribedEvents(): Promise<Set<string>> {
    const model = this.#endpoints
    const tenant = tenantCondition(model, this.#tenant())
    const result = await runStatement(
      model,
      'webhooks: read the subscribed events',
      sql`SELECT ${sql.id('events')} FROM ${sql.id(ENDPOINTS_TABLE)} WHERE ${tenant.where}${sql.id('disabled_reason')} IS NULL`,
      tenant.options,
    )
    const subscribed = new Set<string>()
    for (const row of result.rows) for (const event of events(row['events'])) subscribed.add(event)
    return subscribed
  }

  /**
   * Change an endpoint, atomically and only if it exists in the tenant (with `extra`, only while
   * that holds too). `true` when this call changed it.
   */
  async updateEndpoint(
    id: string,
    changes: EndpointChanges,
    now: number,
    extra?: SqlFragment,
  ): Promise<boolean> {
    const key = idNumber(id)
    if (key === undefined) return false
    const sets = Object.entries(changes).map(([column, value]) =>
      column === 'events'
        ? sql`${sql.id(column)} = ${JSON.stringify(value)}`
        : sql`${sql.id(column)} = ${value}`,
    )
    sets.push(sql`${sql.id('changed_at')} = ${now}`)
    const model = this.#endpoints
    const tenant = tenantCondition(model, this.#tenant())
    const result = await runStatement(
      model,
      'webhooks: change an endpoint',
      sql`UPDATE ${sql.id(ENDPOINTS_TABLE)} SET ${sql.join(sets, ', ')} WHERE ${tenant.where}${sql.id('id')} = ${key}${extra === undefined ? sql`` : sql` AND ${extra}`}`,
      tenant.options,
    )
    return result.rowsAffected === 1
  }

  /**
   * Up to `limit` of the tenant's endpoints with an id above `afterId`, in id order: the pages
   * `webhooks:reseal` walks (whatever the endpoint cap, every row is visited).
   */
  async endpointsAfter(afterId: number, limit: number): Promise<StoredEndpoint[]> {
    const rows = await this.#endpoints
      .query()
      .where('id', '>', afterId)
      .orderBy('id', 'asc')
      .limit(limit)
      .get()
    return rows.map(toEndpoint)
  }

  /**
   * Store an endpoint's secrets sealed again, only while both stored values are still the ones
   * read (`expected`): a rotation in the meantime wins, and its values are sealed with the
   * current key already. `changed_at` is left alone (the secrets themselves did not change).
   * `true` when written.
   */
  async resealEndpoint(
    id: string,
    expected: { readonly secret: string; readonly previousSecret: string | undefined },
    values: {
      readonly secret: string
      readonly previousSecret: string | null
      readonly previousSecretUntil: number | null
    },
  ): Promise<boolean> {
    const key = idNumber(id)
    if (key === undefined) return false
    const model = this.#endpoints
    const tenant = tenantCondition(model, this.#tenant())
    const previous =
      expected.previousSecret === undefined
        ? sql`${sql.id('previous_secret')} IS NULL`
        : sql`${sql.id('previous_secret')} = ${expected.previousSecret}`
    const result = await runStatement(
      model,
      'webhooks: re-seal an endpoint’s secrets with the current key',
      sql`UPDATE ${sql.id(ENDPOINTS_TABLE)} SET ${sql.id('secret')} = ${values.secret}, ${sql.id('previous_secret')} = ${values.previousSecret}, ${sql.id('previous_secret_until')} = ${values.previousSecretUntil} WHERE ${tenant.where}${sql.id('id')} = ${key} AND ${sql.id('secret')} = ${expected.secret} AND ${previous}`,
      tenant.options,
    )
    return result.rowsAffected === 1
  }

  /**
   * Disable an endpoint that is still enabled. `true` when this call disabled it (so exactly one
   * caller emits the event and cancels the pending deliveries).
   */
  disableEndpoint(id: string, reason: DisableReason, now: number): Promise<boolean> {
    return this.updateEndpoint(
      id,
      { disabled_reason: reason },
      now,
      sql`${sql.id('disabled_reason')} IS NULL`,
    )
  }

  /** Reset the failure count after a success. */
  async recordSuccess(id: string, now: number): Promise<void> {
    const model = this.#endpoints
    const tenant = tenantCondition(model, this.#tenant())
    await runStatement(
      model,
      'webhooks: record a successful attempt',
      sql`UPDATE ${sql.id(ENDPOINTS_TABLE)} SET ${sql.id('consecutive_failures')} = ${0}, ${sql.id('last_success_at')} = ${now} WHERE ${tenant.where}${sql.id('id')} = ${Number(id)}`,
      tenant.options,
    )
  }

  /**
   * Count one failed attempt atomically (`consecutive_failures + 1`, so parallel failures each
   * count) and return the endpoint as it is now (the new count, its last success), or
   * `undefined` when it was deleted meanwhile.
   */
  async recordFailure(id: string, now: number): Promise<StoredEndpoint | undefined> {
    const model = this.#endpoints
    const tenant = tenantCondition(model, this.#tenant())
    await runStatement(
      model,
      'webhooks: record a failed attempt',
      sql`UPDATE ${sql.id(ENDPOINTS_TABLE)} SET ${sql.id('consecutive_failures')} = ${sql.id('consecutive_failures')} + 1, ${sql.id('last_failure_at')} = ${now} WHERE ${tenant.where}${sql.id('id')} = ${Number(id)}`,
      tenant.options,
    )
    return this.findEndpoint(id)
  }

  /**
   * Delete an endpoint with its deliveries and attempts (explicitly, not relying on the engine's
   * foreign-key cascade). `true` when it existed.
   */
  async deleteEndpoint(id: string): Promise<boolean> {
    const key = idNumber(id)
    if (key === undefined) return false
    return this.transaction(async () => {
      const deliveries = this.#deliveries
      const tenant = tenantCondition(deliveries, this.#tenant())
      await runStatement(
        deliveries,
        'webhooks: delete an endpoint’s attempts',
        sql`DELETE FROM ${sql.id(ATTEMPTS_TABLE)} WHERE ${tenant.where}${sql.id('delivery_id')} IN (SELECT ${sql.id('id')} FROM ${sql.id(DELIVERIES_TABLE)} WHERE ${tenant.where}${sql.id('endpoint_id')} = ${key})`,
        tenant.options,
      )
      await runStatement(
        deliveries,
        'webhooks: delete an endpoint’s deliveries',
        sql`DELETE FROM ${sql.id(DELIVERIES_TABLE)} WHERE ${tenant.where}${sql.id('endpoint_id')} = ${key}`,
        tenant.options,
      )
      const result = await runStatement(
        this.#endpoints,
        'webhooks: delete an endpoint',
        sql`DELETE FROM ${sql.id(ENDPOINTS_TABLE)} WHERE ${tenant.where}${sql.id('id')} = ${key}`,
        tenant.options,
      )
      return result.rowsAffected === 1
    })
  }

  // ---- deliveries -------------------------------------------------------------------------

  /**
   * Take the endpoint's ping slot: one conditional write of `last_ping_at`, true only when no
   * ping was taken in the last `cooldownMs`. One statement, so of several pings at once exactly
   * one wins on every engine (a read-then-insert would let them all through).
   */
  async takePing(endpointId: string, now: number, cooldownMs: number): Promise<boolean> {
    const key = idNumber(endpointId)
    if (key === undefined) return false
    const model = this.#endpoints
    const tenant = tenantCondition(model, this.#tenant())
    const taken = await retryTransient(
      () =>
        runStatement(
          model,
          'webhooks: take the ping slot',
          sql`UPDATE ${sql.id(ENDPOINTS_TABLE)} SET ${sql.id('last_ping_at')} = ${now} WHERE ${tenant.where}${sql.id('id')} = ${key} AND (${sql.id('last_ping_at')} IS NULL OR ${sql.id('last_ping_at')} <= ${now - cooldownMs})`,
          tenant.options,
        ),
      0,
    )
    return taken === 1
  }

  /**
   * How many of the tenant's deliveries hold or are about to take an in-flight slot: claimed
   * (`sending` with a live claim) plus `pending`, due and not deferred (a job for each is on the
   * queue, or the sweep will send it). Creation dispatches jobs only for the cap minus this, so
   * repeated bursts never queue more than a cap's worth of jobs per tenant (RFC-0035 §6.6).
   */
  async inFlight(now: number): Promise<number> {
    const claimed = await this.#deliveries
      .query()
      .where('status', 'sending')
      .where('claimed_until', '>=', now)
      .count()
    const queued = await this.#deliveries
      .query()
      .where('status', 'pending')
      .where('next_attempt_at', '<=', now)
      .whereNull('deferred_at')
      .count()
    return claimed + queued
  }

  /**
   * Insert a pending delivery. `undefined` when this endpoint already has this message (a
   * redelivered event): the unique `(endpoint_id, message_id)` index makes sending idempotent.
   * With `deferredUntil` it is inserted deferred (the tenant had no free in-flight capacity): it
   * gets no job, a finished attempt hands it a slot (`takeDeferred`), and the sweep is the
   * backstop from `deferredUntil` on.
   *
   * The insert runs in its own (nested) transaction, a SAVEPOINT inside the caller's: on
   * PostgreSQL a unique violation aborts the whole transaction otherwise, and the next endpoint's
   * insert in the same `send()` would fail.
   */
  async insertDelivery(values: {
    readonly endpointId: string
    readonly event: string
    readonly uuid: string
    readonly messageId: string
    readonly payload: string
    readonly now: number
    readonly deferredUntil?: number
  }): Promise<StoredDelivery | undefined> {
    try {
      const row = await this.transaction(() =>
        this.#deliveries.forceCreate({
          uuid: values.uuid,
          endpoint_id: Number(values.endpointId),
          event: values.event,
          message_id: values.messageId,
          payload: values.payload,
          status: 'pending',
          attempts: 0,
          series_start: 0,
          next_attempt_at: values.deferredUntil ?? values.now,
          deferred_at: values.deferredUntil === undefined ? null : values.now,
          claimed_until: null,
          last_status: null,
          last_error: null,
          queued_at: values.now,
          finished_at: null,
        }),
      )
      return toDelivery(row)
    } catch (error) {
      if (isUniqueViolationOn(error, DELIVERY_MESSAGE_INDEX, tenantColumnSafe(this.#deliveries)))
        return undefined
      throw error
    }
  }

  /** One delivery of the tenant by its public id (a UUID), or `undefined`. */
  async findDeliveryByUuid(uuid: string): Promise<StoredDelivery | undefined> {
    const key = publicId(uuid)
    if (key === undefined) return undefined
    const row = await this.#deliveries.query().where('uuid', key).first()
    return row === undefined ? undefined : toDelivery(row)
  }

  /** One delivery of the tenant by its internal id, or `undefined`. */
  async findDelivery(id: string): Promise<StoredDelivery | undefined> {
    const key = idNumber(id)
    if (key === undefined) return undefined
    const row = await this.#deliveries.query().where('id', key).first()
    return row === undefined ? undefined : toDelivery(row)
  }

  /**
   * A page of the tenant's deliveries, newest first, with optional filters. `endpointId` is the
   * endpoint's internal id (the service resolves the public one); the cursor is a public id.
   */
  async pageDeliveries(filters: {
    readonly endpointId: string | undefined
    readonly status: DeliveryStatus | undefined
    readonly event: string | undefined
    readonly cursor: string | undefined
    readonly limit: number
  }): Promise<Page<StoredDelivery>> {
    let query: RowQuery = this.#deliveries.query()
    if (filters.endpointId !== undefined) {
      const endpoint = idNumber(filters.endpointId)
      if (endpoint === undefined) return { data: [], nextCursor: null }
      query = query.where('endpoint_id', endpoint)
    }
    if (filters.status !== undefined) query = query.where('status', filters.status)
    if (filters.event !== undefined) query = query.where('event', filters.event)
    if (filters.cursor !== undefined)
      query = query.where('id', '<', await anchor(this.#deliveries, filters.cursor))
    const rows = await query
      .orderBy('id', 'desc')
      .limit(filters.limit + 1)
      .get()
    return page(rows, filters.limit, toDelivery)
  }

  /** A delivery's attempts, oldest first (at most `limit`). */
  async attemptsOf(deliveryId: string, limit: number): Promise<StoredAttempt[]> {
    const key = idNumber(deliveryId)
    if (key === undefined) return []
    const rows = await this.#attempts
      .query()
      .where('delivery_id', key)
      .orderBy('attempt', 'asc')
      .limit(limit)
      .get()
    return rows.map(toAttempt)
  }

  /**
   * Deliveries ready to send: pending and due, or claimed by a worker whose claim expired (it
   * crashed or was stopped). Oldest first, at most `limit`.
   */
  async due(now: number, limit: number, deferred = true): Promise<StoredDelivery[]> {
    let pendingQuery = this.#deliveries
      .query()
      .where('status', 'pending')
      .where('next_attempt_at', '<=', now)
    // Deferred deliveries are taken one at a time instead (takeDeferred), when asked.
    if (!deferred) pendingQuery = pendingQuery.whereNull('deferred_at')
    const pending = await pendingQuery.orderBy('id', 'asc').limit(limit).get()
    const stale = await this.#deliveries
      .query()
      .where('status', 'sending')
      .where('claimed_until', '<', now)
      .orderBy('id', 'asc')
      .limit(limit)
      .get()
    return [...pending, ...stale]
      .map(toDelivery)
      .sort((a, b) => Number(a.id) - Number(b.id))
      .slice(0, limit)
  }

  /**
   * Claim a delivery for one attempt: `pending` and due, or `sending` with an expired claim. The
   * attempt counter moves in the same statement. The claimed attempt number, or `undefined` when
   * someone else has it (or it is not due).
   */
  async claim(
    id: string,
    now: number,
    claimMs: number,
    maxInFlight = 0,
  ): Promise<number | undefined> {
    const key = idNumber(id)
    if (key === undefined) return undefined
    const model = this.#deliveries
    const tenant = tenantCondition(model, this.#tenant())
    // The tenant's live claims, counted in the same statement. The count sits in a derived
    // table: MySQL refuses a subquery on the table being updated otherwise (error 1093), and
    // SQLite and PostgreSQL accept the same form.
    const capped =
      maxInFlight > 0
        ? sql` AND (SELECT ${sql.id('n')} FROM (SELECT COUNT(*) AS ${sql.id('n')} FROM ${sql.id(DELIVERIES_TABLE)} WHERE ${tenant.where}${sql.id('status')} = ${'sending'} AND ${sql.id('claimed_until')} >= ${now}) AS ${sql.id('in_flight')}) < ${maxInFlight}`
        : sql``
    const statement = sql`UPDATE ${sql.id(DELIVERIES_TABLE)} SET ${sql.id('status')} = ${'sending'}, ${sql.id('attempts')} = ${sql.id('attempts')} + 1, ${sql.id('claimed_until')} = ${now + claimMs}, ${sql.id('deferred_at')} = ${null} WHERE ${tenant.where}${sql.id('id')} = ${key} AND ((${sql.id('status')} = ${'pending'} AND ${sql.id('next_attempt_at')} <= ${now}) OR (${sql.id('status')} = ${'sending'} AND ${sql.id('claimed_until')} < ${now}))${capped}`
    // A lost lock race (MySQL takes shared locks on the counted rows; a deadlock is possible
    // between two claims of one tenant) changed nothing: try once more, then leave the delivery
    // due for the next job or sweep.
    const affected = await retryTransient(
      () => runStatement(model, 'webhooks: claim a delivery', statement, tenant.options),
      0,
    )
    if (affected !== 1) return undefined
    return (await this.findDelivery(id))?.attempts
  }

  /**
   * Put a claimable delivery (pending and due, or with an expired claim) back to `pending` until
   * `until`, without counting an attempt: the tenant was at its in-flight cap. `true` when this
   * call deferred it (`false`: someone else claimed it, or it is not due).
   */
  async defer(id: string, now: number, until: number): Promise<boolean> {
    const key = idNumber(id)
    if (key === undefined) return false
    const model = this.#deliveries
    const tenant = tenantCondition(model, this.#tenant())
    const statement = sql`UPDATE ${sql.id(DELIVERIES_TABLE)} SET ${sql.id('status')} = ${'pending'}, ${sql.id('next_attempt_at')} = ${until}, ${sql.id('claimed_until')} = ${null}, ${sql.id('deferred_at')} = COALESCE(${sql.id('deferred_at')}, ${now}) WHERE ${tenant.where}${sql.id('id')} = ${key} AND ((${sql.id('status')} = ${'pending'} AND ${sql.id('next_attempt_at')} <= ${now}) OR (${sql.id('status')} = ${'sending'} AND ${sql.id('claimed_until')} < ${now}))`
    return this.transaction(async () => {
      const affected = await retryTransient(
        () =>
          runStatement(
            model,
            'webhooks: defer a delivery over the in-flight cap',
            statement,
            tenant.options,
          ),
        0,
      )
      if (affected === 1) await this.markDue(until)
      return affected === 1
    })
  }

  /**
   * Take the tenant's oldest deferred delivery for one job: it becomes due now and loses its
   * deferred mark, so no other hand-off or sweep takes it again. Its id, or `undefined` when none
   * waits. Two workers racing for the same row: the loser looks for the next one.
   */
  async takeDeferred(now: number): Promise<string | undefined> {
    const model = this.#deliveries
    const tenant = tenantCondition(model, this.#tenant())
    for (let round = 0; round < 3; round += 1) {
      const oldest = await model
        .query()
        .where('status', 'pending')
        .whereNotNull('deferred_at')
        .orderBy('id', 'asc')
        .first()
      if (oldest === undefined) return undefined
      const id = String(oldest['id'])
      const taken = await this.transaction(async () => {
        const affected = await retryTransient(
          () =>
            runStatement(
              model,
              'webhooks: hand a freed slot to a deferred delivery',
              sql`UPDATE ${sql.id(DELIVERIES_TABLE)} SET ${sql.id('next_attempt_at')} = ${now}, ${sql.id('deferred_at')} = ${null} WHERE ${tenant.where}${sql.id('id')} = ${Number(id)} AND ${sql.id('status')} = ${'pending'} AND ${sql.id('deferred_at')} IS NOT NULL`,
              tenant.options,
            ),
          0,
        )
        // Due now: if its job is lost, the next sweep must still visit this tenant.
        if (affected === 1) await this.markDue(now)
        return affected === 1
      })
      if (taken) return id
    }
    return undefined
  }

  /**
   * Write an attempt's result, only while this worker still holds the claim (`sending` with the
   * attempt number it claimed). `true` when written.
   */
  async finish(id: string, attempt: number, result: DeliveryResult): Promise<boolean> {
    const model = this.#deliveries
    const tenant = tenantCondition(model, this.#tenant())
    const write = async (): Promise<boolean> => {
      const written = await runStatement(
        model,
        'webhooks: finish a delivery attempt',
        sql`UPDATE ${sql.id(DELIVERIES_TABLE)} SET ${sql.id('status')} = ${result.status}, ${sql.id('next_attempt_at')} = ${result.nextAttemptAt}, ${sql.id('claimed_until')} = ${null}, ${sql.id('last_status')} = ${result.lastStatus}, ${sql.id('last_error')} = ${result.lastError}, ${sql.id('finished_at')} = ${result.finishedAt} WHERE ${tenant.where}${sql.id('id')} = ${Number(id)} AND ${sql.id('status')} = ${'sending'} AND ${sql.id('attempts')} = ${attempt}`,
        tenant.options,
      )
      return written.rowsAffected === 1
    }
    const due = result.status === 'pending' ? result.nextAttemptAt : null
    if (due === null) return write()
    // A rescheduled attempt: the tenant's due mark moves with it, in the same transaction.
    return this.transaction(async () => {
      const written = await write()
      if (written) await this.markDue(due)
      return written
    })
  }

  /** Record one attempt (a duplicate attempt number, from a lost race, is ignored). */
  async insertAttempt(values: {
    readonly deliveryId: string
    readonly attempt: number
    readonly startedAt: number
    readonly durationMs: number
    readonly statusCode: number | undefined
    readonly outcome: AttemptOutcome
    readonly error: AttemptError | undefined
  }): Promise<void> {
    try {
      await this.#attempts.forceCreate({
        delivery_id: Number(values.deliveryId),
        attempt: values.attempt,
        started_at: values.startedAt,
        duration_ms: values.durationMs,
        status_code: values.statusCode ?? null,
        outcome: values.outcome,
        error: values.error ?? null,
      })
    } catch (error) {
      if (!isUniqueViolationOn(error, ATTEMPT_NUMBER_INDEX, tenantColumnSafe(this.#attempts)))
        throw error
    }
  }

  /** Cancel an endpoint's pending deliveries (it was disabled). The number cancelled. */
  async cancelPending(endpointId: string, now: number): Promise<number> {
    const model = this.#deliveries
    const tenant = tenantCondition(model, this.#tenant())
    const result = await runStatement(
      model,
      'webhooks: cancel pending deliveries',
      sql`UPDATE ${sql.id(DELIVERIES_TABLE)} SET ${sql.id('status')} = ${'cancelled'}, ${sql.id('finished_at')} = ${now}, ${sql.id('next_attempt_at')} = ${null} WHERE ${tenant.where}${sql.id('endpoint_id')} = ${Number(endpointId)} AND ${sql.id('status')} = ${'pending'}`,
      tenant.options,
    )
    return result.rowsAffected
  }

  /**
   * Put a failed or cancelled delivery back in the queue, due now, with a new series of attempts
   * (a manual retry, RFC-0035 §8): `series_start` becomes the attempts made so far, so attempt
   * numbers continue (`(delivery_id, attempt)` stays unique) while the attempt limit and the
   * backoff count from the new series. `true` when this call did it.
   */
  async requeue(id: string, now: number): Promise<boolean> {
    // `payload IS NOT NULL` in the statement itself: a prune that drops the payload between the
    // caller's read and this write must not leave an empty body pending.
    const key = idNumber(id)
    if (key === undefined) return false
    const model = this.#deliveries
    const tenant = tenantCondition(model, this.#tenant())
    return this.transaction(async () => {
      const result = await runStatement(
        model,
        'webhooks: retry a delivery',
        sql`UPDATE ${sql.id(DELIVERIES_TABLE)} SET ${sql.id('status')} = ${'pending'}, ${sql.id('series_start')} = ${sql.id('attempts')}, ${sql.id('next_attempt_at')} = ${now}, ${sql.id('deferred_at')} = ${null}, ${sql.id('finished_at')} = ${null} WHERE ${tenant.where}${sql.id('id')} = ${key} AND ${sql.id('status')} IN (${'failed'}, ${'cancelled'}) AND ${sql.id('payload')} IS NOT NULL`,
        tenant.options,
      )
      if (result.rowsAffected === 1) await this.markDue(now)
      return result.rowsAffected === 1
    })
  }

  /**
   * Delete finished deliveries (and their attempts) that finished before `before`, and null the
   * payload of finished deliveries that finished before `payloadBefore` (RFC-0035 §4
   * `payloadRetentionDays`: the signed body may hold customer data; the log row stays useful
   * without it). Pending and sending deliveries are never touched: they still need their body.
   */
  async prune(before: number, payloadBefore: number = before): Promise<PruneResult> {
    return this.transaction(async () => {
      const model = this.#deliveries
      const tenant = tenantCondition(model, this.#tenant())
      const done = sql`${sql.id('status')} IN (${'succeeded'}, ${'failed'}, ${'cancelled'})`
      const finished = sql`${tenant.where}${done} AND ${sql.id('finished_at')} < ${before}`
      await runStatement(
        model,
        'webhooks: prune old attempts',
        sql`DELETE FROM ${sql.id(ATTEMPTS_TABLE)} WHERE ${tenant.where}${sql.id('delivery_id')} IN (SELECT ${sql.id('id')} FROM ${sql.id(DELIVERIES_TABLE)} WHERE ${finished})`,
        tenant.options,
      )
      const result = await runStatement(
        model,
        'webhooks: prune old deliveries',
        sql`DELETE FROM ${sql.id(DELIVERIES_TABLE)} WHERE ${finished}`,
        tenant.options,
      )
      const nulled = await runStatement(
        model,
        'webhooks: drop the payloads of old finished deliveries',
        sql`UPDATE ${sql.id(DELIVERIES_TABLE)} SET ${sql.id('payload')} = NULL WHERE ${tenant.where}${done} AND ${sql.id('finished_at')} < ${payloadBefore} AND ${sql.id('payload')} IS NOT NULL`,
        tenant.options,
      )
      return { deliveries: result.rowsAffected, payloads: nulled.rowsAffected }
    })
  }
}

/**
 * Run a conditional statement; a lost lock race is tried once more, then counts as `fallback`
 * rows affected (nothing changed, so the caller treats it as "someone else has it").
 */
async function retryTransient(
  run: () => Promise<{ readonly rowsAffected: number }>,
  fallback: number,
): Promise<number> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return (await run()).rowsAffected
    } catch (error) {
      if (!isTransientConflict(error)) throw error
    }
  }
  return fallback
}

/**
 * The table's tenant column, or `undefined` (no tenancy, or a table missing from the snapshot:
 * a unique-violation check must never throw a second error).
 */
function tenantColumnSafe(model: RowModel): string | undefined {
  try {
    return tenantColumnOf(model)
  } catch {
    return undefined
  }
}

/** A path or cursor id as a positive integer, or `undefined` (never passed to SQL unchecked). */
export function idNumber(value: string): number | undefined {
  if (!/^[1-9][0-9]{0,15}$/.test(value)) return undefined
  const n = Number(value)
  return Number.isSafeInteger(n) ? n : undefined
}

/**
 * A page of rows; the next cursor is the last row's **public** id (an auto-increment id in a
 * cursor would show how many rows the app has).
 */
function page<T extends { readonly uuid: string }>(
  rows: readonly ModelRow[],
  limit: number,
  map: (row: ModelRow) => T,
): Page<T> {
  const data = rows.slice(0, limit).map(map)
  const last = data.at(-1)
  return { data, nextCursor: rows.length > limit && last !== undefined ? last.uuid : null }
}

/**
 * The internal id a cursor (the public id of the last row of the previous page) stands for, in
 * the current tenant. A cursor whose row is gone (deleted or pruned since) or belongs to another
 * team is refused the same way as a malformed one, so a cursor can't be used to probe ids.
 *
 * @throws WebhooksError `webhooks_invalid_query`
 */
async function anchor(model: RowModel, cursor: string): Promise<number> {
  const key = publicId(cursor)
  const row = key === undefined ? undefined : await model.query().where('uuid', key).first()
  const id = row === undefined ? undefined : idNumber(String(row['id']))
  if (id === undefined)
    throw new WebhooksError('webhooks_invalid_query', {
      message: 'The cursor is not valid (any more): start again from the first page.',
    })
  return id
}

function events(value: unknown): readonly string[] {
  if (typeof value !== 'string') return []
  try {
    const parsed: unknown = JSON.parse(value)
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string') : []
  } catch {
    return []
  }
}

const DISABLE_REASONS = new Set<string>([
  'failures',
  'gone',
  'address_blocked',
  'secret_unreadable',
  'manual',
])

function toEndpoint(row: ModelRow): StoredEndpoint {
  const reason = textValue(row['disabled_reason'])
  return {
    id: String(row['id']),
    uuid: String(row['uuid'] ?? ''),
    url: String(row['url'] ?? ''),
    description: String(row['description'] ?? ''),
    events: events(row['events']),
    secret: String(row['secret'] ?? ''),
    previousSecret: textValue(row['previous_secret']),
    previousSecretUntil: numberValue(row['previous_secret_until']),
    // An unknown value (edited by hand) still counts as disabled: fail closed.
    disabledReason:
      reason === undefined
        ? undefined
        : DISABLE_REASONS.has(reason)
          ? (reason as DisableReason)
          : 'manual',
    consecutiveFailures: numberValue(row['consecutive_failures']) ?? 0,
    lastSuccessAt: numberValue(row['last_success_at']),
    lastFailureAt: numberValue(row['last_failure_at']),
    createdAt: numberValue(row['registered_at']) ?? 0,
    updatedAt: numberValue(row['changed_at']) ?? 0,
  }
}

function toDelivery(row: ModelRow): StoredDelivery {
  const status = String(row['status'] ?? 'failed')
  return {
    id: String(row['id']),
    uuid: String(row['uuid'] ?? ''),
    endpointId: String(row['endpoint_id']),
    event: String(row['event'] ?? ''),
    messageId: String(row['message_id'] ?? ''),
    payload: String(row['payload'] ?? ''),
    status: (DELIVERY_STATUSES as readonly string[]).includes(status)
      ? (status as DeliveryStatus)
      : 'failed',
    attempts: numberValue(row['attempts']) ?? 0,
    seriesStart: numberValue(row['series_start']) ?? 0,
    nextAttemptAt: numberValue(row['next_attempt_at']),
    claimedUntil: numberValue(row['claimed_until']),
    lastStatus: numberValue(row['last_status']),
    lastError: textValue(row['last_error']),
    createdAt: numberValue(row['queued_at']) ?? 0,
    finishedAt: numberValue(row['finished_at']),
  }
}

function toAttempt(row: ModelRow): StoredAttempt {
  return {
    id: String(row['id']),
    deliveryId: String(row['delivery_id']),
    attempt: numberValue(row['attempt']) ?? 0,
    startedAt: numberValue(row['started_at']) ?? 0,
    durationMs: numberValue(row['duration_ms']) ?? 0,
    statusCode: numberValue(row['status_code']),
    outcome: row['outcome'] === 'succeeded' ? 'succeeded' : 'failed',
    error: textValue(row['error']),
  }
}
