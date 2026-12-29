/**
 * `WebhookService`: everything the package does, behind one class the provider builds once.
 *
 * - **Sending** (`send`, and the event-bus bridge `handleEvent`): one pending delivery per enabled
 *   endpoint of the tenant subscribed to the event, then queue jobs only for the tenant's free
 *   in-flight capacity (the rest wait deferred and are handed on as attempts finish). A job
 *   carries only `{ deliveryId, tenantId }`.
 * - **Guarantees:** `send()` called inside the transaction that makes the change is the
 *   guaranteed path (the delivery rows commit or roll back with it; jobs go out after commit).
 *   Bridged events are **at most once** until the framework's outbox ships (RFC-0006, gap 14): an
 *   event emitted after a commit is lost if the process dies before the listener's insert
 *   commits.
 * - **Delivering** (`deliver`, the job's body, and `sweep`, the `webhooks:retry` command): claim,
 *   sign, send through the SSRF-guarded client, record the attempt, decide what is next.
 * - **Managing** endpoints and deliveries for the admin API.
 *
 * Failure scenarios (RFC-0035 §14):
 * - **A worker crashes mid-attempt:** the delivery stays `sending` until `claimed_until`, then the
 *   sweep (or a redelivered job) claims it again; the attempt counter already moved, so the
 *   schedule continues and attempt numbers never repeat.
 * - **Two workers, or a redelivered job and the sweep, at once:** only one claim wins.
 * - **The secret can't be decrypted** (the app key was rotated without keeping the old key): the
 *   attempt fails closed without sending, and the endpoint is disabled with `secret_unreadable`
 *   until its secret is rotated.
 * - **The queue can't take the job:** the delivery stays pending and the sweep sends it.
 * - **A delayed retry on the sync connection** (which runs jobs at dispatch and ignores delays):
 *   nothing is dispatched; the scheduled `webhooks:retry` sends it when due.
 *
 * @module
 */
import type { HttpClient } from '@strutvane/framework'
import type { Actor, DomainEvent, Logger, PermissionProvider } from '@strutvane/framework/contracts'
import { currentTenant, runWithTenant, sql } from '@strutvane/framework/database'
import { configError, errorFields, issue, WebhooksError } from './errors.ts'
import type { ReceiptStore } from './incoming/receipts.ts'
import { createWebhookVerifier, type WebhookVerifier } from './incoming/verifier.ts'
import { type EndpointDraft, type EndpointPatch, MAX_SUBSCRIPTIONS } from './input.ts'
import { ENDPOINT_DISABLED_EVENT, isTenantId, messageIdFor, PING_EVENT } from './names.ts'
import { buildBody, dataFor } from './payload.ts'
import { type AttemptVerdict, type DisableReason, nextDelaySeconds } from './retry.ts'
import type { SecretBox } from './secrets.ts'
import { sendAttempt } from './sender.ts'
import { DEFAULT_MAX_IN_FLIGHT, type EventSettings, type WebhooksSettings } from './settings.ts'
import { generateSecret } from './signature.ts'
import type {
  DeliveryStatus,
  EndpointChanges,
  Page,
  PruneResult,
  StoredAttempt,
  StoredDelivery,
  StoredEndpoint,
  WebhookStore,
} from './store.ts'

/** One day in milliseconds (retention settings are in days). */
const DAY_MS = 86_400_000

type Mutable<T> = { -readonly [K in keyof T]: T[K] }

/** How long a claim lasts beyond the request timeout before another worker may take over. */
export const CLAIM_GRACE_MS = 60_000

/** How many times a create looks for a free endpoint slot before giving up with a 409. */
export const SLOT_ROUNDS = 5

/**
 * How long a deferred delivery waits for the sweep, at least (up to twice this, jittered), when no
 * finished attempt hands it a slot first.
 */
export const DEFER_SECONDS = 60

/** The shortest time between two pings of one endpoint. */
export const PING_COOLDOWN_MS = 60_000

/** The most attempts listed with a delivery. */
export const MAX_ATTEMPTS_LISTED = 100

/** The most deliveries one sweep sends. */
export const SWEEP_LIMIT = 100

/**
 * How long the event-bus bridge trusts its per-process cache of a tenant's subscribed events
 * (RFC-0035 §3: at most 30 s). A write by this process clears the tenant's entry at once; a write
 * by another process is seen within this time.
 */
export const SUBSCRIPTION_CACHE_MS = 30_000

/** The most tenants the subscription cache holds (the oldest entry goes first). */
export const MAX_CACHED_TENANTS = 10_000

/**
 * The event-bus listener's budget: the bus awaits its listeners, so a slower listener holds up
 * the code that emitted the event, and is logged as a warning.
 */
export const LISTENER_BUDGET_MS = 50

/**
 * The event bus as this package uses it (the framework's `EventBus`, untyped by event name).
 *
 * @example
 * const bus = app.make(EventBusToken) as unknown as WebhookBus
 */
export interface WebhookBus {
  on(type: string, listener: (event: DomainEvent) => void | Promise<void>): () => void
  emit(
    type: string,
    payload: unknown,
    options?: { readonly tenantId?: string; readonly idempotencyKey?: string },
  ): Promise<unknown>
}

/**
 * How the service reaches the queue (the provider builds it).
 *
 * @example
 * const jobs: DeliveryJobs = { now: async (id) => {…}, later: async (id, seconds) => {…}, delays: () => true }
 */
export interface DeliveryJobs {
  /** Dispatch the delivery job now (after the current transaction commits). */
  now(deliveryId: string): Promise<void>
  /** Dispatch it after `seconds`. Only called when {@link DeliveryJobs.delays} is true. */
  later(deliveryId: string, seconds: number): Promise<void>
  /** Can the queue hold a delayed job? (`false` for the sync connection, or no queue.) */
  delays(): boolean
}

/** What the service is built from. */
export interface WebhookServiceOptions {
  readonly settings: WebhooksSettings
  readonly store: WebhookStore
  readonly box: SecretBox
  readonly http: () => HttpClient
  readonly bus: () => WebhookBus | undefined
  readonly jobs: DeliveryJobs
  readonly now: () => number
  /** A new UUIDv7, the message id's source for a `send()` without an `idempotencyKey`. */
  readonly ids: () => string
  readonly logger: Logger
  readonly tenancy: boolean
  /** The replay store for incoming webhooks. */
  readonly receipts: () => ReceiptStore
  /**
   * The app's `PermissionProvider` (`PermissionProviderToken`), for catalogue events that name a
   * `permission`; `undefined` when none is bound (such events can't be subscribed to then).
   */
  readonly permissions?: () => PermissionProvider | undefined
  /** Jitter source (tests pass a fixed one). Default `Math.random`. */
  readonly random?: () => number
}

/**
 * An endpoint as the API shows it: never its secret.
 *
 * @example
 * view.enabled // true
 */
export interface EndpointView {
  /** The public id (a UUIDv7): the `{id}` in the admin API's URLs. */
  readonly id: string
  readonly url: string
  readonly description: string
  readonly events: readonly string[]
  readonly enabled: boolean
  readonly disabledReason: DisableReason | null
  readonly consecutiveFailures: number
  readonly lastSuccessAt: string | null
  readonly lastFailureAt: string | null
  /** While a rotated-out secret is still sent: until when (ISO 8601). */
  readonly previousSecretUntil: string | null
  readonly createdAt: string
  readonly updatedAt: string
}

/**
 * A delivery as the API shows it.
 *
 * @example
 * view.status // 'succeeded'
 */
export interface DeliveryView {
  /** The public id (a UUIDv7). */
  readonly id: string
  /** The endpoint's public id. */
  readonly endpointId: string
  readonly event: string
  readonly messageId: string
  readonly status: DeliveryStatus
  readonly attempts: number
  readonly nextAttemptAt: string | null
  readonly lastStatus: number | null
  readonly lastError: string | null
  readonly createdAt: string
  readonly finishedAt: string | null
}

/**
 * An attempt as the API shows it.
 *
 * @example
 * view.statusCode // 204
 */
export interface AttemptView {
  readonly attempt: number
  readonly startedAt: string
  readonly durationMs: number
  readonly statusCode: number | null
  readonly outcome: 'succeeded' | 'failed'
  readonly error: string | null
}

/**
 * A delivery with its payload and attempts (the detail view).
 *
 * @example
 * detail.attemptLog.length // 3
 */
export interface DeliveryDetail extends DeliveryView {
  readonly payload: unknown
  readonly attemptLog: readonly AttemptView[]
}

/**
 * A created or rotated endpoint with its secret: the only time the secret is shown.
 *
 * @example
 * const { endpoint, secret } = await service.createEndpoint(draft)
 */
export interface EndpointWithSecret {
  readonly endpoint: EndpointView
  readonly secret: string
}

/**
 * Options of {@link WebhookService.send}.
 *
 * @example
 * const options: SendOptions = { idempotencyKey: `invoice-paid:${invoice.id}` }
 */
export interface SendOptions {
  /**
   * Gives the message id (`msg_` + its hex when it is a UUID, else the first 32 hex digits of its
   * SHA-256), so an app's own retry of the same send never delivers twice to an endpoint. Without
   * it the message id is a fresh UUIDv7 (every call is a new message).
   */
  readonly idempotencyKey?: string
  /**
   * The tenant to send in, for code that runs outside one (a console command, a job without a
   * tenant) in a tenancy app. A UUID; refused when it differs from the tenant the code already
   * runs in, or when a transaction is open (the switch can't happen inside it). Ignored without
   * tenancy.
   */
  readonly tenantId?: string
  /** When the event happened (ISO 8601), the payload's `timestamp`. Default: now. */
  readonly occurredAt?: string
}

/**
 * What `send()` did.
 *
 * @example
 * (await webhooks().send('invoice.paid', { id: 7 })).deliveries // 2
 */
export interface SendResult {
  readonly messageId: string
  /**
   * New deliveries (endpoints that already had this message are not counted again), deferred
   * ones included.
   */
  readonly deliveries: number
  /**
   * Of those, how many wait for the tenant's in-flight capacity (inserted deferred, without a
   * job; handed on as attempts finish).
   */
  readonly deferred: number
}

/**
 * Options of {@link WebhookService.rotateSecret}.
 *
 * @example
 * const options: RotateOptions = { keepPrevious: false } // a leaked secret: revoke it at once
 */
export interface RotateOptions {
  /**
   * Keep sending the old secret next to the new one for `secrets.overlapHours` (default `true`).
   * `false` revokes it at once.
   */
  readonly keepPrevious?: boolean
}

/**
 * What {@link WebhookService.reseal} did in one tenant.
 *
 * @example
 * (await service.reseal()).unreadable // 0
 */
export interface ResealResult {
  /** Endpoints looked at. */
  readonly endpoints: number
  /** Endpoints whose secrets are now sealed with the current key. */
  readonly resealed: number
  /** Endpoints with a secret no key opens (left as they are; rotate their secrets). */
  readonly unreadable: number
  /** Endpoints rotated while the command ran (their values use the current key already). */
  readonly changed: number
}

/** The changes to an endpoint that are logged for the audit (RFC-0035 §5.3). */
export type AuditAction =
  | 'endpoint.created'
  | 'endpoint.secret_rotated'
  | 'endpoint.deleted'
  | 'endpoint.url_changed'
  | 'endpoint.events_changed'
  | 'endpoint.enabled'
  | 'endpoint.disabled'

/** How many endpoints `reseal()` reads at a time. */
export const RESEAL_PAGE = 200

/** One entry of the subscription cache: a tenant's subscribed events, until `expires`. */
interface CachedSubscriptions {
  readonly events: ReadonlySet<string>
  readonly expires: number
}

/** What one sweep did. */
export interface SweepResult {
  readonly attempted: number
  readonly succeeded: number
  /** With a queue that holds delayed jobs, due deliveries are queued, not sent by the sweep. */
  readonly queued?: number
}

/**
 * The service (see the module docs).
 *
 * @example
 * await app.make(WebhookServiceToken).send('invoice.paid', { id: invoice.id })
 */
export class WebhookService {
  readonly #o: WebhookServiceOptions
  readonly #verifiers = new Map<string, WebhookVerifier>()
  /** Tenant (`''` without tenancy) → its subscribed events, for the event-bus bridge. */
  readonly #subscriptions = new Map<string, CachedSubscriptions>()
  /** Moves on every endpoint write, so a read that raced with the write isn't cached. */
  #generation = 0

  constructor(options: WebhookServiceOptions) {
    this.#o = options
  }

  /** The resolved settings. */
  get settings(): WebhooksSettings {
    return this.#o.settings
  }

  /**
   * The verifier for the incoming source `source` (`config/webhooks.ts` `incoming.<source>`), with
   * the app's replay store.
   *
   * @throws WebhooksError `webhooks_invalid_config` when the source is not configured
   * @example
   * await webhooks().verifier('billing').verify(request)
   */
  verifier(source: string): WebhookVerifier {
    const found = this.#verifiers.get(source)
    if (found !== undefined) return found
    const incoming = this.#o.settings.incoming
    const settings = Object.hasOwn(incoming, source) ? incoming[source] : undefined
    if (settings === undefined)
      throw configError(
        `incoming.${source.slice(0, 64)}`,
        'defined to receive webhooks from this source',
      )
    const verifier = createWebhookVerifier({
      secrets: settings.secrets,
      toleranceSeconds: settings.toleranceSeconds,
      maxBytes: settings.maxBytes,
      receipts: this.#o.receipts(),
      source,
      now: this.#o.now,
    })
    this.#verifiers.set(source, verifier)
    return verifier
  }

  // ---- sending ----------------------------------------------------------------------------

  /**
   * Send `event` with `data` to every enabled endpoint of the current tenant subscribed to it.
   * Only events in the catalogue may be sent, and only the catalogue's `fields` of `data` leave
   * the app.
   *
   * **The guaranteed path:** call it inside the transaction that makes the change. The delivery
   * rows commit or roll back with it, and the jobs are dispatched after the commit; a crash
   * before the commit loses the change and the deliveries together, never one without the other.
   * (Events bridged from the event bus are at most once until the framework's outbox ships.)
   *
   * Idempotent per `options.idempotencyKey`: the same key never creates a second delivery for an
   * endpoint. Without it every call is a new message (a fresh UUIDv7).
   *
   * @throws WebhooksError `webhooks_unknown_event`, `webhooks_tenant_required` (tenancy on and no
   * tenant: neither a current one nor a valid `tenantId`, or a `tenantId` that differs from the
   * current tenant or would need a switch inside an open transaction), `webhooks_invalid_payload`,
   * `webhooks_payload_too_large`, `webhooks_unavailable`
   * @example
   * await webhooks().send('invoice.paid', { id: invoice.id, total: invoice.total }, {
   *   idempotencyKey: `invoice-paid:${invoice.id}`,
   * })
   */
  async send(event: string, data: unknown, options: SendOptions = {}): Promise<SendResult> {
    const definition = this.#definition(event)
    if (definition === undefined)
      throw new WebhooksError('webhooks_unknown_event', {
        message: 'This event is not in the webhook catalogue (config/webhooks.ts events).',
      })
    const messageId = messageIdFor(options.idempotencyKey ?? this.#o.ids())
    const work = (): Promise<SendResult> =>
      this.#enqueue(
        event,
        dataFor(definition, data),
        { messageId, occurredAt: options.occurredAt },
        () => this.#o.store.subscribed(event),
      )
    const target = this.#sendTenant(options.tenantId)
    return target === undefined ? work() : runWithTenant(target, work)
  }

  /**
   * The tenant `send()` must switch to for `requested` (its `tenantId` option), or `undefined` to
   * stay where it runs. Fails closed: a malformed id, a different tenant than the current one, or
   * a switch inside an open transaction (which began in no tenant) is `webhooks_tenant_required`.
   */
  #sendTenant(requested: string | undefined): string | undefined {
    if (!this.#o.tenancy || requested === undefined) return undefined
    if (!isTenantId(requested))
      throw new WebhooksError('webhooks_tenant_required', {
        message: 'The tenantId option of send() must be a tenant id (a UUID).',
        hint: 'Pass the id of a row in your tenants table, or call send() inside the tenant.',
      })
    const target = requested.toLowerCase()
    const current = currentTenant()
    if (current === target) return undefined
    if (current !== undefined)
      throw new WebhooksError('webhooks_tenant_required', {
        message: 'The tenantId option of send() differs from the tenant this code runs in.',
        hint: 'Leave tenantId out inside a tenant, or call send() outside runWithTenant.',
      })
    if (this.#o.store.inTransaction())
      throw new WebhooksError('webhooks_tenant_required', {
        message: 'send() can’t switch to the tenantId option inside an open transaction.',
        hint: 'Start the transaction inside runWithTenant(tenantId, …) and call send() there.',
      })
    return target
  }

  /** The catalogue entry for `event`, or `undefined` when it isn't listed. */
  #definition(event: string): EventSettings | undefined {
    const events = this.#o.settings.events
    return Object.hasOwn(events, event) ? events[event] : undefined
  }

  /**
   * The event-bus bridge, for every catalogue event with `listen` (RFC-0035 §3). **At most once**
   * until the framework's outbox ships: an event emitted after a commit is lost if the process
   * dies before this listener's insert commits. For guaranteed delivery the app calls `send()`
   * inside the transaction that makes the change.
   *
   * - **Message id:** from `event.idempotencyKey` (the event id unless the emitter set one), so an
   *   emitter's retry with the same key creates no second delivery; `occurredAt` becomes the
   *   payload's timestamp.
   * - **Tenant** (tenancy apps): the event's `tenantId`; with the catalogue's `tenant: 'context'`,
   *   else the tenant the emitting code runs in. An event without a tenant is not delivered
   *   (debug log); one whose `tenantId` differs from the context's is not delivered (warning,
   *   names only). The switch to the event's tenant happens only while no transaction is open.
   * - **Cost:** a per-process cache of each tenant's subscribed events (at most
   *   {@link SUBSCRIPTION_CACHE_MS}, cleared by this process's endpoint writes), so an event no
   *   endpoint wants costs no query. A listener slower than {@link LISTENER_BUDGET_MS} is logged.
   * - **Errors** are caught and logged by name and code: a webhook failure never breaks the code
   *   that emitted the event.
   *
   * @example
   * bus.on('invoice.paid', (event) => service.handleEvent(event))
   */
  async handleEvent(event: DomainEvent): Promise<void> {
    const started = this.#o.now()
    try {
      await this.#bridge(event)
    } catch (error) {
      this.#o.logger.error('webhooks: an event could not be queued for delivery', {
        event: event.type,
        ...errorFields(error),
      })
    } finally {
      const ms = this.#o.now() - started
      if (ms > LISTENER_BUDGET_MS)
        this.#o.logger.warn('webhooks: the event listener took longer than its budget', {
          event: event.type,
          ms,
          budgetMs: LISTENER_BUDGET_MS,
          hint: 'Use a real queue connection (not sync), so deliveries run in the workers.',
        })
    }
  }

  async #bridge(event: DomainEvent): Promise<void> {
    const definition = this.#definition(event.type)
    if (definition === undefined) return
    const decided = this.#eventTenant(event, definition)
    if (decided === null) return
    const key =
      typeof event.idempotencyKey === 'string' && event.idempotencyKey !== ''
        ? event.idempotencyKey
        : event.id
    const run = async (): Promise<void> => {
      this.#ready()
      if (!(await this.#subscribes(event.type))) return
      await this.#enqueue(
        event.type,
        dataFor(definition, event.payload),
        { messageId: messageIdFor(String(key)), occurredAt: event.occurredAt },
        () => this.#o.store.subscribed(event.type),
      )
    }
    if (decided === undefined || decided === currentTenant()) return run()
    if (this.#o.store.inTransaction()) {
      this.#o.logger.warn(
        'webhooks: an event was not sent (its tenant differs inside a transaction)',
        {
          event: event.type,
          hint: 'Emit tenant events inside their tenant (runWithTenant), or after the transaction.',
        },
      )
      return
    }
    return runWithTenant(decided, run)
  }

  /**
   * The tenant a bridged event is delivered in (RFC-0035 §3): a tenant id, `undefined` without
   * tenancy (the app's endpoints), or `null` when it is not delivered (logged).
   */
  #eventTenant(event: DomainEvent, definition: EventSettings): string | undefined | null {
    if (!this.#o.tenancy) return undefined
    const context = currentTenant()
    const own = event.tenantId
    if (own !== undefined) {
      if (!isTenantId(own)) {
        this.#o.logger.warn('webhooks: an event with a malformed tenant id was not sent', {
          event: event.type,
        })
        return null
      }
      const tenant = own.toLowerCase()
      if (context !== undefined && context !== tenant) {
        this.#o.logger.warn(
          'webhooks: an event was not sent (its tenant differs from the tenant it was emitted in)',
          { event: event.type },
        )
        return null
      }
      return tenant
    }
    if (definition.tenant === 'context' && context !== undefined) return context
    this.#o.logger.debug('webhooks: an event without a tenant was not sent', {
      event: event.type,
      hint:
        definition.tenant === 'context'
          ? 'Emit the event inside the tenant (runWithTenant) or with { tenantId }.'
          : "Emit the event with { tenantId }, or set tenant: 'context' on it in config/webhooks.ts.",
    })
    return null
  }

  /**
   * Does any enabled endpoint of the current tenant subscribe to `event`? From the per-process
   * cache while it is fresh (see {@link SUBSCRIPTION_CACHE_MS}), else one query that refills it.
   */
  async #subscribes(event: string): Promise<boolean> {
    const key = currentTenant() ?? ''
    const now = this.#o.now()
    const cached = this.#subscriptions.get(key)
    if (cached !== undefined && cached.expires > now) return cached.events.has(event)
    const generation = this.#generation
    const events = await this.#o.store.subscribedEvents()
    // An endpoint write while the query ran may have made the answer stale: use it, don't keep it.
    if (generation === this.#generation) {
      this.#subscriptions.delete(key)
      if (this.#subscriptions.size >= MAX_CACHED_TENANTS) {
        const oldest = this.#subscriptions.keys().next()
        if (oldest.done !== true) this.#subscriptions.delete(oldest.value)
      }
      this.#subscriptions.set(key, { events, expires: now + SUBSCRIPTION_CACHE_MS })
    }
    return events.has(event)
  }

  /** This process changed the current tenant's endpoints: drop its cached subscriptions. */
  #forgetSubscriptions(): void {
    this.#generation += 1
    this.#subscriptions.delete(currentTenant() ?? '')
  }

  /**
   * Insert one delivery per target endpoint in one transaction, then queue jobs for the tenant's
   * free in-flight capacity only (RFC-0035 §6.1 step 2, §6.6). With a queue that holds delayed
   * jobs and a cap in force, the deliveries past the free capacity are inserted deferred: no job,
   * handed a slot as attempts finish, the sweep as backstop. So a burst never puts more than a
   * cap's worth of jobs on the queue per tenant. On the sync connection (or without a queue)
   * deliveries run inline one after another and the claim-time cap applies instead.
   */
  async #enqueue(
    event: string,
    data: unknown,
    options: { readonly messageId: string; readonly occurredAt?: string | undefined },
    targets: () => Promise<StoredEndpoint[]>,
  ): Promise<SendResult> {
    this.#ready()
    const { store } = this.#o
    const now = this.#o.now()
    const occurredAt =
      options.occurredAt !== undefined && !Number.isNaN(Date.parse(options.occurredAt))
        ? new Date(options.occurredAt).toISOString()
        : new Date(now).toISOString()
    const messageId = options.messageId
    const body = buildBody(event, occurredAt, data, this.#o.settings.delivery.maxPayloadBytes)
    const endpoints = await targets()
    const cap = this.#cap()
    const limited = cap > 0 && this.#o.jobs.delays()
    const queued: string[] = []
    let deferred = 0
    let earliest: number | undefined
    await store.transaction(async () => {
      // Precision: exact on SQLite (one writer); two simultaneous sends on PostgreSQL or MySQL can
      // each see the same free capacity. A fairness bound, like the claim-time cap.
      let free =
        limited && endpoints.length > 0
          ? Math.max(0, cap - (await store.inFlight(now)))
          : Number.POSITIVE_INFINITY
      for (const endpoint of endpoints) {
        const wait = free <= 0
        const delivery = await store.insertDelivery({
          endpointId: endpoint.id,
          uuid: this.#o.ids().toLowerCase(),
          event,
          messageId,
          payload: body,
          now,
          ...(wait ? { deferredUntil: now + this.#deferMs() } : {}),
        })
        if (delivery === undefined) continue
        const due = delivery.nextAttemptAt ?? now
        earliest = earliest === undefined ? due : Math.min(earliest, due)
        if (wait) deferred += 1
        else {
          queued.push(delivery.id)
          free -= 1
        }
      }
      // The tenant's due mark, in the same transaction: webhooks:retry visits it from then on.
      if (earliest !== undefined) await store.markDue(earliest)
    })
    for (const id of queued) await this.#dispatch(id)
    if (deferred > 0)
      this.#o.logger.debug('webhooks: deliveries were deferred (tenant at its in-flight cap)', {
        event,
        deferred,
      })
    return { messageId, deliveries: queued.length + deferred, deferred }
  }

  async #dispatch(id: string): Promise<void> {
    try {
      await this.#o.jobs.now(id)
    } catch (error) {
      // The delivery is saved as pending: the sweep sends it.
      this.#o.logger.warn('webhooks: the delivery job could not be queued; the sweep sends it', {
        delivery: id,
        ...errorFields(error),
      })
    }
  }

  // ---- delivering -------------------------------------------------------------------------

  /**
   * Make one attempt of a delivery, if it is due and nobody else holds it (the queue job's body).
   * Returns the verdict, or `undefined` when there was nothing to do.
   *
   * @example
   * await service.deliver('42')
   */
  async deliver(id: string): Promise<AttemptVerdict | undefined> {
    // Fail closed before claiming: in a tenancy app whose tables lost their tenant column, the
    // conditional statements would match by id alone.
    this.#ready()
    const { store, settings, now: clock } = this.#o
    const claimedAt = clock()
    const cap = this.#cap()
    const attempt = await store.claim(
      id,
      claimedAt,
      settings.delivery.timeoutMs + CLAIM_GRACE_MS,
      cap,
    )
    if (attempt === undefined) {
      if (cap > 0) await this.#deferOverCap(id, claimedAt)
      return undefined
    }
    const delivery = await store.findDelivery(id)
    const endpoint =
      delivery === undefined ? undefined : await store.findEndpoint(delivery.endpointId)
    if (delivery === undefined || endpoint === undefined) return undefined
    if (endpoint.disabledReason !== undefined) {
      await store.finish(id, attempt, {
        status: 'cancelled',
        nextAttemptAt: null,
        lastStatus: null,
        lastError: null,
        finishedAt: clock(),
      })
      await this.#handOff()
      return undefined
    }
    if (delivery.payload === '') {
      // The payload was dropped (payloadRetentionDays): never sign and send an empty body.
      await store.finish(id, attempt, {
        status: 'failed',
        nextAttemptAt: null,
        lastStatus: null,
        lastError: 'payload_missing',
        finishedAt: clock(),
      })
      await this.#handOff()
      return undefined
    }
    const secrets = this.#secretsOf(endpoint, claimedAt)
    if (secrets === undefined)
      // An app-configuration problem, not the receiver's: most likely a worker running with a
      // different APP_KEY. Retried like any failure (so one misconfigured worker doesn't disable
      // every endpoint it touches); only the normal failure threshold disables the endpoint.
      this.#o.logger.error('webhooks: an endpoint secret could not be decrypted', {
        endpoint: endpoint.uuid,
        hint: 'Check that every worker has the same APP_KEY, and that a replaced key is still listed in APP_PREVIOUS_KEYS.',
      })
    const started = clock()
    const result =
      secrets === undefined
        ? {
            verdict: { kind: 'retry', error: 'secret_unreadable' } as AttemptVerdict,
            statusCode: undefined,
          }
        : await sendAttempt(
            this.#o.http(),
            {
              url: endpoint.url,
              messageId: delivery.messageId,
              timestamp: Math.floor(started / 1000),
              body: delivery.payload,
              secrets,
            },
            {
              timeoutMs: settings.delivery.timeoutMs,
              maxResponseBytes: settings.delivery.maxResponseBytes,
              allow: settings.endpoints.allow,
              ports: settings.endpoints.ports,
              appHost: settings.endpoints.appHost,
              allowHttp: settings.endpoints.allowHttp,
              allowIpLiterals: settings.endpoints.allowIpLiterals,
            },
            started,
          )
    const finished = clock()
    const verdict = result.verdict
    await store.insertAttempt({
      deliveryId: id,
      attempt,
      startedAt: started,
      durationMs: Math.max(0, finished - started),
      statusCode: result.statusCode,
      outcome: verdict.kind === 'succeeded' ? 'succeeded' : 'failed',
      error: verdict.kind === 'succeeded' ? undefined : verdict.error,
    })
    await this.#settle(delivery, endpoint, attempt, verdict, result.statusCode, finished)
    await this.#handOff()
    return verdict
  }

  /**
   * The in-flight cap in force: the setting, else {@link DEFAULT_MAX_IN_FLIGHT} with tenancy and
   * no cap without (one app-wide cap would let one slow endpoint hold every slot).
   */
  #cap(): number {
    return (
      this.#o.settings.delivery.maxInFlightPerTenant ??
      (this.#o.tenancy ? DEFAULT_MAX_IN_FLIGHT : 0)
    )
  }

  /**
   * An attempt just freed a slot: queue the tenant's oldest deferred delivery, if one waits. One
   * job per freed slot, so a backlog drains at the cap's pace without a job per waiting delivery
   * (the sweep is the backstop when this job is lost). Only with a queue that runs jobs later: on
   * the sync connection the job would run inside this one.
   */
  async #handOff(): Promise<void> {
    if (this.#cap() === 0 || !this.#o.jobs.delays()) return
    try {
      const next = await this.#o.store.takeDeferred(this.#o.now())
      if (next !== undefined) await this.#o.jobs.now(next)
    } catch (error) {
      this.#o.logger.warn(
        'webhooks: a deferred delivery could not be queued; the sweep sends it',
        errorFields(error),
      )
    }
  }

  /**
   * The claim failed: when the delivery is still claimable, the tenant was at its in-flight cap,
   * so the delivery waits a little (no attempt counted, nothing dropped) and the worker is free
   * for other tenants at once.
   */
  async #deferOverCap(id: string, now: number): Promise<void> {
    // No job is queued here (a job per waiting delivery would flood the shared queue): a finished
    // attempt hands its slot to the oldest deferred delivery, and the sweep is the backstop.
    const waitMs = this.#deferMs()
    if (!(await this.#o.store.defer(id, now, now + waitMs))) return
    this.#o.logger.debug('webhooks: a delivery was deferred (tenant at its in-flight cap)', {
      delivery: id,
      seconds: waitMs / 1000,
    })
  }

  /**
   * How long a deferred delivery waits for the sweep when no finished attempt hands it a slot
   * first: {@link DEFER_SECONDS} to twice that, jittered so a deferred burst doesn't come due at
   * one instant.
   */
  #deferMs(): number {
    return (DEFER_SECONDS + Math.floor((this.#o.random ?? Math.random)() * DEFER_SECONDS)) * 1000
  }

  /** The secrets to sign with: the current one, then the previous one while it overlaps. */
  #secretsOf(endpoint: StoredEndpoint, now: number): string[] | undefined {
    const current = this.#o.box.open(endpoint.secret, endpoint.uuid)
    if (current === undefined) return undefined
    const secrets = [current]
    if (
      endpoint.previousSecret !== undefined &&
      endpoint.previousSecretUntil !== undefined &&
      endpoint.previousSecretUntil > now
    ) {
      const previous = this.#o.box.open(endpoint.previousSecret, endpoint.uuid)
      if (previous !== undefined) secrets.push(previous)
    }
    return secrets
  }

  async #settle(
    delivery: StoredDelivery,
    endpoint: StoredEndpoint,
    attempt: number,
    verdict: AttemptVerdict,
    statusCode: number | undefined,
    now: number,
  ): Promise<void> {
    const { store, settings } = this.#o
    const lastStatus = statusCode ?? null
    if (verdict.kind === 'succeeded') {
      await store.recordSuccess(endpoint.id, now)
      await store.finish(delivery.id, attempt, {
        status: 'succeeded',
        nextAttemptAt: null,
        lastStatus,
        lastError: null,
        finishedAt: now,
      })
      return
    }
    const counted = (await store.recordFailure(endpoint.id, now)) ?? endpoint
    const disableNow = this.#pastDisableRule(counted, now)
    // The attempt within the current series: a manual retry starts a new series of maxAttempts
    // (attempt numbers continue), with the backoff schedule from its start.
    const inSeries = attempt - delivery.seriesStart
    const retry =
      verdict.kind === 'retry' && inSeries < settings.delivery.maxAttempts && !disableNow
    if (retry) {
      const delay = nextDelaySeconds(
        settings.delivery.backoff,
        inSeries,
        verdict.retryAfterSeconds,
        this.#o.random,
      )
      const written = await store.finish(delivery.id, attempt, {
        status: 'pending',
        nextAttemptAt: now + delay * 1000,
        lastStatus,
        lastError: verdict.error,
        finishedAt: null,
      })
      if (written && this.#o.jobs.delays()) {
        try {
          await this.#o.jobs.later(delivery.id, delay)
        } catch (error) {
          this.#o.logger.warn('webhooks: a retry could not be queued; the sweep sends it', {
            delivery: delivery.id,
            ...errorFields(error),
          })
        }
      }
      return
    }
    await store.finish(delivery.id, attempt, {
      status: 'failed',
      nextAttemptAt: null,
      lastStatus,
      lastError: verdict.error,
      finishedAt: now,
    })
    const reason: DisableReason | undefined =
      verdict.kind === 'disable'
        ? verdict.reason
        : disableNow
          ? verdict.error === 'secret_unreadable'
            ? 'secret_unreadable'
            : 'failures'
          : undefined
    if (reason !== undefined) await this.#disable(endpoint, reason, now)
  }

  /**
   * The disable rule (RFC-0035 §6.4): at least `disableAfterFailures` failed attempts in a row
   * **and** at least `disableAfterHours` since the endpoint's last success (or its registration,
   * when it never succeeded). Failures alone would disable a busy endpoint after a minute of
   * downtime; the time alone would disable one that is rarely sent to.
   */
  #pastDisableRule(endpoint: StoredEndpoint, now: number): boolean {
    const { disableAfterFailures, disableAfterHours } = this.#o.settings.endpoints
    if (endpoint.consecutiveFailures < disableAfterFailures) return false
    const since = Math.max(endpoint.lastSuccessAt ?? 0, endpoint.createdAt)
    return now - since >= disableAfterHours * 3_600_000
  }

  async #disable(endpoint: StoredEndpoint, reason: DisableReason, now: number): Promise<boolean> {
    const { store, logger } = this.#o
    const endpointId = endpoint.id
    if (!(await store.disableEndpoint(endpointId, reason, now))) return false
    this.#forgetSubscriptions()
    const cancelled = await store.cancelPending(endpointId, now)
    logger.warn('webhooks: an endpoint was disabled', {
      endpoint: endpoint.uuid,
      reason,
      cancelled,
    })
    const bus = this.#o.bus()
    if (bus !== undefined) {
      const tenant = currentTenant()
      try {
        await bus.emit(
          ENDPOINT_DISABLED_EVENT,
          { endpointId: endpoint.uuid, reason },
          tenant === undefined ? {} : { tenantId: tenant },
        )
      } catch (error) {
        logger.warn('webhooks: the endpoint-disabled event failed', errorFields(error))
      }
    }
    return true
  }

  /**
   * Send what is due in the current tenant (pending and due, or with an expired claim), one at a
   * time: the `webhooks:retry` command, scheduled every minute. With a queue that holds delayed
   * jobs, the due deliveries are queued instead (`queued`). `deadline` (epoch ms) stops an
   * inline sweep early; the rest waits for the next run.
   *
   * @example
   * await service.sweep()
   */
  async sweep(limit: number = SWEEP_LIMIT, deadline?: number): Promise<SweepResult> {
    this.#ready()
    const { store, jobs, now } = this.#o
    if (jobs.delays()) {
      // A real queue: hand the due deliveries to the workers (the sweep stays quick, and one
      // tenant's slow receivers don't hold the scheduler). Deferred ones are taken at most a
      // cap's worth per run (normally finished attempts hand them on), so a deferred backlog
      // isn't re-queued all at once every minute.
      //
      // A pending delivery normally has its own (delayed) job on the queue: the sweep is the
      // backstop for a lost one. So it only re-queues deliveries overdue by more than a whole
      // attempt (a healthy queue has claimed them by then), and at most a cap's worth per run:
      // when workers fall behind, each sweep must not add another job per waiting delivery.
      const cap = this.#cap()
      const overdue = now() - this.#o.settings.delivery.timeoutMs - CLAIM_GRACE_MS
      const due = await store.due(overdue, cap > 0 ? Math.min(limit, cap) : limit, false)
      for (const delivery of due) await this.#dispatch(delivery.id)
      let queued = due.length
      for (let taken = 0; taken < cap; taken += 1) {
        const next = await store.takeDeferred(now())
        if (next === undefined) break
        await this.#dispatch(next)
        queued += 1
      }
      await store.settleDue()
      return { attempted: 0, succeeded: 0, queued }
    }
    const due = await store.due(now(), limit)
    let attempted = 0
    let succeeded = 0
    for (const delivery of due) {
      if (deadline !== undefined && now() >= deadline) break
      const verdict = await this.deliver(delivery.id)
      if (verdict === undefined) continue
      attempted += 1
      if (verdict.kind === 'succeeded') succeeded += 1
    }
    // The tenant's due mark: its earliest remaining due time, or cleared when nothing waits.
    await store.settleDue()
    return { attempted, succeeded }
  }

  /**
   * In the current tenant (`webhooks:prune`): delete finished deliveries older than
   * `retentionDays`, and null the payload of finished deliveries older than
   * `payloadRetentionDays` (they stay in the log, without the body, and can't be retried).
   *
   * @example
   * await service.prune() // { deliveries: 120, payloads: 840 }
   */
  async prune(): Promise<PruneResult> {
    this.#ready()
    const now = this.#o.now()
    const { retentionDays, payloadRetentionDays } = this.#o.settings
    return this.#o.store.prune(now - retentionDays * DAY_MS, now - payloadRetentionDays * DAY_MS)
  }

  // ---- managing ---------------------------------------------------------------------------

  /**
   * The catalogue events `actor` may subscribe to, for the admin API (names and descriptions;
   * never field lists or permission names). An event that names a `permission` is listed only
   * when the app's `PermissionProvider` allows it to `actor`.
   *
   * @example
   * await service.catalogue(ctx.user) // [{ name: 'invoice.paid', description: 'An invoice was paid' }]
   */
  async catalogue(
    actor: Actor | null,
  ): Promise<{ readonly name: string; readonly description: string }[]> {
    const decisions = new Map<string, Promise<boolean>>()
    const listed: { readonly name: string; readonly description: string }[] = []
    for (const event of Object.values(this.#o.settings.events))
      if (await this.#maySubscribe(actor, event, decisions))
        listed.push({ name: event.name, description: event.description })
    return listed
  }

  /**
   * The events of `events` that `actor` may **not** subscribe an endpoint to (their catalogue
   * entry names a `permission` the app's `PermissionProvider` doesn't grant, or no provider is
   * bound). The admin API turns each into an `event_not_permitted` issue. Events not in the
   * catalogue are left to the validation (`unknown_event`).
   *
   * @example
   * await service.notPermitted(ctx.user, ['invoice.paid', 'audit.logged']) // ['audit.logged']
   */
  async notPermitted(actor: Actor | null, events: readonly string[]): Promise<string[]> {
    const decisions = new Map<string, Promise<boolean>>()
    const refused: string[] = []
    for (const name of events) {
      const event = this.#definition(name)
      if (event !== undefined && !(await this.#maySubscribe(actor, event, decisions)))
        refused.push(name)
    }
    return refused
  }

  /**
   * May `actor` subscribe to `event`? Without a `permission`: yes. With one: only when the bound
   * `PermissionProvider` answers `allowed: true`; no provider, a throw or anything else denies
   * (logged by name and code). `decisions` asks the provider once per permission per call.
   */
  #maySubscribe(
    actor: Actor | null,
    event: EventSettings,
    decisions: Map<string, Promise<boolean>>,
  ): Promise<boolean> {
    const permission = event.permission
    if (permission === undefined) return Promise.resolve(true)
    let decision = decisions.get(permission)
    if (decision === undefined) {
      const provider = this.#o.permissions?.()
      decision =
        provider === undefined
          ? Promise.resolve(false)
          : provider.can(actor, permission).then(
              (answer) => answer.allowed === true,
              (error: unknown) => {
                this.#o.logger.warn('webhooks: a permission check failed (denied)', {
                  permission,
                  ...errorFields(error),
                })
                return false
              },
            )
      decisions.set(permission, decision)
    }
    return decision
  }

  /**
   * Create an endpoint with a new secret, shown once. Its public id is a fresh UUIDv7, and the
   * secret is sealed for it (RFC-0035 §5.3). Logged for the audit (`endpoint.created`, with
   * `actor`'s id; never the URL or the secret).
   *
   * @throws WebhooksError `webhooks_limit_reached`, `webhooks_conflict`
   * @example
   * const { endpoint, secret } = await service.createEndpoint({ url, description: '', events: ['invoice.paid'] }, ctx.user)
   */
  async createEndpoint(
    draft: EndpointDraft,
    actor: Actor | null = null,
  ): Promise<EndpointWithSecret> {
    this.#ready()
    const { store, settings, box } = this.#o
    const cap = settings.endpoints.maxPerTenant
    const uuid = this.#o.ids().toLowerCase()
    const secret = generateSecret()
    const sealed = box.seal(secret, uuid)
    // Each endpoint takes the lowest free slot from 1 to the cap; the unique (tenant, slot) index
    // lets only one of two concurrent creates have a slot, and the loser looks again. So the cap
    // holds under any concurrency, on every engine, without locks.
    // Listed first, so the retry and prune commands visit this tenant even if the insert's
    // answer is lost (the row is idempotent and harmless without an endpoint).
    const tenant = currentTenant()
    if (this.#o.tenancy && tenant !== undefined && store.tenantListInstalled())
      await store.rememberTenant(tenant, this.#o.now())
    for (let round = 0; round < SLOT_ROUNDS; round += 1) {
      const used = new Set(await store.usedSlots())
      if (used.size >= cap) throw new WebhooksError('webhooks_limit_reached')
      let slot = 1
      while (used.has(slot)) slot += 1
      if (slot > cap) throw new WebhooksError('webhooks_limit_reached')
      const now = this.#o.now()
      const endpoint = await store.insertEndpoint({
        uuid,
        url: draft.url,
        description: draft.description,
        events: draft.events.slice(0, MAX_SUBSCRIPTIONS),
        secret: sealed,
        slot,
        now,
      })
      if (endpoint === undefined) continue
      this.#forgetSubscriptions()
      this.#audit('endpoint.created', endpoint, actor)
      return { endpoint: endpointView(endpoint), secret }
    }
    throw new WebhooksError('webhooks_conflict', {
      message: 'Endpoints were being created at the same time. Try again.',
    })
  }

  /**
   * Every tenant that has registered an endpoint (tenancy apps; the retry and prune commands
   * visit each). Empty without tenancy or before the migration.
   *
   * @example
   * for (const tenant of await service.knownTenants()) await runWithTenant(tenant, () => service.sweep())
   */
  async knownTenants(): Promise<string[]> {
    const { store, tenancy } = this.#o
    if (!tenancy || !store.tenantListInstalled()) return []
    return store.tenants()
  }

  /**
   * The tenants with deliveries due by now (their `next_due_at` has come): the ones
   * `webhooks:retry` visits without `--tenant`. Empty without tenancy or before the migration.
   *
   * @example
   * for (const tenant of await service.dueTenants()) await runWithTenant(tenant, () => service.sweep())
   */
  async dueTenants(): Promise<string[]> {
    const { store, tenancy } = this.#o
    if (!tenancy || !store.tenantListInstalled()) return []
    return store.dueTenants(this.#o.now())
  }

  /** One endpoint of the tenant, by its public id (`EndpointView.id`, a UUID). */
  async findEndpoint(id: string): Promise<EndpointView | undefined> {
    this.#ready()
    const endpoint = await this.#o.store.findEndpointByUuid(id)
    return endpoint === undefined ? undefined : endpointView(endpoint)
  }

  /** A page of the tenant's endpoints, newest first. */
  async listEndpoints(cursor: string | undefined, limit: number): Promise<Page<EndpointView>> {
    this.#ready()
    const page = await this.#o.store.pageEndpoints(cursor, limit)
    return { data: page.data.map(endpointView), nextCursor: page.nextCursor }
  }

  /**
   * Change an endpoint. `enabled: true` re-enables it and resets its failure count; `false`
   * disables it by hand (pending deliveries are cancelled). A URL change, a change of events and
   * enabling or disabling are logged for the audit, with `actor`'s id (never the URL).
   *
   * @throws WebhooksError `webhooks_not_found`
   * @example
   * await service.updateEndpoint(endpoint.id, { enabled: true }, ctx.user)
   */
  async updateEndpoint(
    id: string,
    patch: EndpointPatch,
    actor: Actor | null = null,
  ): Promise<EndpointView> {
    this.#ready()
    const { store } = this.#o
    const now = this.#o.now()
    const existing = await store.findEndpointByUuid(id)
    if (existing === undefined) throw new WebhooksError('webhooks_not_found')
    const key = existing.id
    const changes: Mutable<EndpointChanges> = {}
    if (patch.url !== undefined) changes.url = patch.url
    if (patch.description !== undefined) changes.description = patch.description
    if (patch.events !== undefined) changes.events = patch.events
    if (patch.enabled === true) {
      changes.disabled_reason = null
      changes.consecutive_failures = 0
    }
    if (Object.keys(changes).length > 0 && !(await store.updateEndpoint(key, changes, now)))
      throw new WebhooksError('webhooks_not_found')
    this.#forgetSubscriptions()
    if (patch.url !== undefined && patch.url !== existing.url)
      this.#audit('endpoint.url_changed', existing, actor)
    if (patch.events !== undefined) this.#audit('endpoint.events_changed', existing, actor)
    if (patch.enabled === true && existing.disabledReason !== undefined)
      this.#audit('endpoint.enabled', existing, actor)
    if (patch.enabled === false && (await this.#disable(existing, 'manual', now)))
      this.#audit('endpoint.disabled', existing, actor)
    return this.#mustFind(key)
  }

  /**
   * Replace an endpoint's secret. The old one keeps being sent next to the new one for
   * `secrets.overlapHours`, so the receiver can switch without dropping a message;
   * `{ keepPrevious: false }` revokes it at once instead (a leaked secret). Logged for the audit
   * (`endpoint.secret_rotated`, with `actor`'s id; never a secret).
   *
   * @throws WebhooksError `webhooks_not_found`, `webhooks_conflict` (a concurrent rotation)
   * @example
   * const { secret } = await service.rotateSecret(endpoint.id, { keepPrevious: false }, ctx.user)
   */
  async rotateSecret(
    id: string,
    options: RotateOptions = {},
    actor: Actor | null = null,
  ): Promise<EndpointWithSecret> {
    this.#ready()
    const { store, box, settings } = this.#o
    const now = this.#o.now()
    const existing = await store.findEndpointByUuid(id)
    if (existing === undefined) throw new WebhooksError('webhooks_not_found')
    const key = existing.id
    const secret = generateSecret()
    const overlapMs = settings.secrets.overlapHours * 3_600_000
    // An unreadable current secret is not kept as "previous": it could never sign anything.
    const keep =
      options.keepPrevious !== false &&
      overlapMs > 0 &&
      box.open(existing.secret, existing.uuid) !== undefined
    const changes: Mutable<EndpointChanges> = {
      secret: box.seal(secret, existing.uuid),
      previous_secret: keep ? existing.secret : null,
      previous_secret_until: keep ? now + overlapMs : null,
    }
    if (existing.disabledReason === 'secret_unreadable') {
      changes.disabled_reason = null
      changes.consecutive_failures = 0
    }
    // Only if the secret is still the one read above: of two rotations at once, the second gets
    // a 409 instead of silently returning a secret that was overwritten (never used to sign).
    if (
      !(await store.updateEndpoint(
        key,
        changes,
        now,
        sql`${sql.id('secret')} = ${existing.secret}`,
      ))
    ) {
      if ((await store.findEndpoint(key)) === undefined)
        throw new WebhooksError('webhooks_not_found')
      throw new WebhooksError('webhooks_conflict', {
        message: 'The secret was rotated at the same time by another request. Rotate again.',
      })
    }
    // Rotating can re-enable an endpoint (secret_unreadable).
    this.#forgetSubscriptions()
    this.#audit('endpoint.secret_rotated', existing, actor, { keptPrevious: keep })
    return { endpoint: await this.#mustFind(key), secret }
  }

  /**
   * Delete an endpoint with its delivery log. Logged for the audit (`endpoint.deleted`).
   *
   * @throws WebhooksError `webhooks_not_found`
   * @example
   * await service.deleteEndpoint(endpoint.id, ctx.user)
   */
  async deleteEndpoint(id: string, actor: Actor | null = null): Promise<void> {
    this.#ready()
    const existing = await this.#o.store.findEndpointByUuid(id)
    if (existing === undefined || !(await this.#o.store.deleteEndpoint(existing.id)))
      throw new WebhooksError('webhooks_not_found')
    this.#forgetSubscriptions()
    this.#audit('endpoint.deleted', existing, actor)
  }

  /**
   * Seal every secret of the current tenant's endpoints again with the app's current key
   * (`node strut webhooks:reseal`, a step of an `APP_KEY` rotation, RFC-0035 §5.3): the current
   * secret, and the previous one while its overlap lasts. A previous secret whose overlap has
   * ended is cleared (it never signs again). Idempotent: run it again at any time.
   *
   * - A value that can't be opened (sealed with a key the app no longer has, or tampered with)
   *   is left as it is, and its endpoint counted in `unreadable` (logged by uuid): rotate that
   *   endpoint's secret. The other value of the endpoint is still re-sealed when it opens.
   * - A rotation at the same moment wins (`changed`): its values use the current key already.
   *
   * @example
   * await service.reseal() // { endpoints: 3, resealed: 3, unreadable: 0, changed: 0 }
   */
  async reseal(): Promise<ResealResult> {
    this.#ready()
    const { store, box } = this.#o
    const now = this.#o.now()
    let endpoints = 0
    let resealed = 0
    let unreadable = 0
    let changed = 0
    let after = 0
    for (;;) {
      const page = await store.endpointsAfter(after, RESEAL_PAGE)
      for (const endpoint of page) {
        endpoints += 1
        after = Number(endpoint.id)
        const current = box.open(endpoint.secret, endpoint.uuid)
        const overlapping =
          endpoint.previousSecret !== undefined &&
          endpoint.previousSecretUntil !== undefined &&
          endpoint.previousSecretUntil > now
        const previous =
          overlapping && endpoint.previousSecret !== undefined
            ? box.open(endpoint.previousSecret, endpoint.uuid)
            : undefined
        if (current === undefined || (overlapping && previous === undefined)) {
          unreadable += 1
          this.#o.logger.warn('webhooks: an endpoint secret could not be re-sealed', {
            endpoint: endpoint.uuid,
            hint: 'Rotate this endpoint’s secret (POST …/rotate), or keep the old key in APP_PREVIOUS_KEYS.',
          })
        }
        // Nothing to write without the current secret; an unreadable previous one stays as it is.
        if (current === undefined) continue
        const written = await store.resealEndpoint(
          endpoint.id,
          { secret: endpoint.secret, previousSecret: endpoint.previousSecret },
          {
            secret: box.seal(current, endpoint.uuid),
            previousSecret: !overlapping
              ? null
              : previous === undefined
                ? (endpoint.previousSecret ?? null)
                : box.seal(previous, endpoint.uuid),
            previousSecretUntil: overlapping ? (endpoint.previousSecretUntil ?? null) : null,
          },
        )
        if (written) resealed += 1
        else changed += 1
      }
      if (page.length < RESEAL_PAGE) break
    }
    return { endpoints, resealed, unreadable, changed }
  }

  /**
   * One audit line through the framework logger: the action, the endpoint's uuid, the actor's id
   * (null for app code) and the tenant. Never the URL (it can hold a token) or a secret.
   */
  #audit(
    action: AuditAction,
    endpoint: StoredEndpoint,
    actor: Actor | null,
    extra: Readonly<Record<string, boolean>> = {},
  ): void {
    const tenant = currentTenant()
    this.#o.logger.info('webhooks: audit', {
      action,
      endpoint: endpoint.uuid,
      actor: actor === null ? null : String(actor.id),
      ...(tenant === undefined ? {} : { tenant }),
      ...extra,
    })
  }

  /**
   * Send a `webhook.ping` to one enabled endpoint (whatever it subscribes to), to test it.
   *
   * @throws WebhooksError `webhooks_not_found`, `webhooks_conflict` (disabled)
   * @example
   * await service.ping(endpoint.id)
   */
  async ping(id: string): Promise<SendResult> {
    this.#ready()
    const endpoint = await this.#o.store.findEndpointByUuid(id)
    if (endpoint === undefined) throw new WebhooksError('webhooks_not_found')
    if (endpoint.disabledReason !== undefined)
      throw new WebhooksError('webhooks_conflict', {
        message: 'A disabled endpoint can’t be pinged.',
        hint: 'Enable it first (PATCH with { "enabled": true }).',
      })
    // At most one ping a minute per endpoint: each ping can hold a delivery worker for the whole
    // request timeout, so an admin pointing an endpoint at a host that never answers can't keep
    // the shared workers busy by pinging in a loop.
    if (!(await this.#o.store.takePing(endpoint.id, this.#o.now(), PING_COOLDOWN_MS)))
      throw new WebhooksError('webhooks_rate_limited')
    return this.#enqueue(
      PING_EVENT,
      { endpointId: endpoint.uuid },
      { messageId: messageIdFor(this.#o.ids()) },
      async () => [endpoint],
    )
  }

  /**
   * A page of the tenant's deliveries, newest first. `endpointId` and `cursor` are public ids; an
   * endpoint id that isn't the team's gives an empty page (like one without deliveries).
   */
  async listDeliveries(filters: {
    readonly endpointId: string | undefined
    readonly status: DeliveryStatus | undefined
    readonly event: string | undefined
    readonly cursor: string | undefined
    readonly limit: number
  }): Promise<Page<DeliveryView>> {
    this.#ready()
    const { store } = this.#o
    let endpointId: string | undefined
    if (filters.endpointId !== undefined) {
      const endpoint = await store.findEndpointByUuid(filters.endpointId)
      if (endpoint === undefined) return { data: [], nextCursor: null }
      endpointId = endpoint.id
    }
    const page = await store.pageDeliveries({ ...filters, endpointId })
    const uuids = await store.endpointUuids(page.data.map((delivery) => delivery.endpointId))
    return {
      data: page.data.map((delivery) =>
        deliveryView(delivery, uuids.get(delivery.endpointId) ?? ''),
      ),
      nextCursor: page.nextCursor,
    }
  }

  /** One delivery with its payload and attempts, by its public id (`DeliveryView.id`). */
  async findDelivery(id: string): Promise<DeliveryDetail | undefined> {
    this.#ready()
    const { store } = this.#o
    const delivery = await store.findDeliveryByUuid(id)
    if (delivery === undefined) return undefined
    const endpoint = await store.findEndpoint(delivery.endpointId)
    const attempts = await store.attemptsOf(delivery.id, MAX_ATTEMPTS_LISTED)
    return {
      ...deliveryView(delivery, endpoint?.uuid ?? ''),
      payload: delivery.payload === '' ? null : parsedPayload(delivery.payload),
      attemptLog: attempts.map(attemptView),
    }
  }

  /**
   * Retry a failed or cancelled delivery once more, now.
   *
   * @throws WebhooksError `webhooks_not_found`, `webhooks_conflict`
   * @example
   * await service.retryDelivery(delivery.id)
   */
  async retryDelivery(id: string): Promise<DeliveryView> {
    this.#ready()
    const { store } = this.#o
    const delivery = await store.findDeliveryByUuid(id)
    if (delivery === undefined) throw new WebhooksError('webhooks_not_found')
    const endpoint = await store.findEndpoint(delivery.endpointId)
    if (endpoint === undefined || endpoint.disabledReason !== undefined)
      throw new WebhooksError('webhooks_conflict')
    // A delivery whose payload was already nulled (payloadRetentionDays) has nothing to send.
    if (delivery.payload === '') throw new WebhooksError('webhooks_conflict')
    if (!(await store.requeue(delivery.id, this.#o.now())))
      throw new WebhooksError('webhooks_conflict')
    await this.#dispatch(delivery.id)
    const found = await store.findDelivery(delivery.id)
    if (found === undefined) throw new WebhooksError('webhooks_not_found')
    return deliveryView(found, endpoint.uuid)
  }

  async #mustFind(id: string): Promise<EndpointView> {
    const endpoint = await this.#o.store.findEndpoint(id)
    if (endpoint === undefined) throw new WebhooksError('webhooks_not_found')
    return endpointView(endpoint)
  }

  /**
   * Fail closed before touching the tables: they must be migrated, and in a tenancy app they must
   * carry the tenant column and a tenant must be active.
   */
  #ready(): void {
    const { store, tenancy } = this.#o
    if (!store.installed())
      throw new WebhooksError('webhooks_unavailable', {
        message: 'The webhook tables are missing.',
      })
    if (tenancy && !store.tenantScoped())
      throw new WebhooksError('webhooks_unavailable', {
        message: 'The webhook tables have no tenant column, but tenancy is on.',
        hint: 'Add t.tenant() to the webhook tables in a migration (they must be per tenant).',
      })
    if (tenancy && currentTenant() === undefined)
      throw new WebhooksError('webhooks_tenant_required', {
        issues: [issue([], 'required', {}, 'tenant')],
      })
  }
}

const iso = (ms: number | undefined): string | null =>
  ms === undefined ? null : new Date(ms).toISOString()

/**
 * The API view of an endpoint (never the secret).
 *
 * @example
 * endpointView(stored).enabled
 */
export function endpointView(endpoint: StoredEndpoint): EndpointView {
  return {
    id: endpoint.uuid,
    url: endpoint.url,
    description: endpoint.description,
    events: endpoint.events,
    enabled: endpoint.disabledReason === undefined,
    disabledReason: endpoint.disabledReason ?? null,
    consecutiveFailures: endpoint.consecutiveFailures,
    lastSuccessAt: iso(endpoint.lastSuccessAt),
    lastFailureAt: iso(endpoint.lastFailureAt),
    previousSecretUntil:
      endpoint.previousSecret === undefined ? null : iso(endpoint.previousSecretUntil),
    createdAt: new Date(endpoint.createdAt).toISOString(),
    updatedAt: new Date(endpoint.updatedAt).toISOString(),
  }
}

/**
 * The API view of a delivery (without the payload). Both ids are public ones: the delivery's
 * uuid and `endpointUuid`, its endpoint's.
 *
 * @example
 * deliveryView(stored, endpoint.uuid).status
 */
export function deliveryView(delivery: StoredDelivery, endpointUuid: string): DeliveryView {
  return {
    id: delivery.uuid,
    endpointId: endpointUuid,
    event: delivery.event,
    messageId: delivery.messageId,
    status: delivery.status,
    attempts: delivery.attempts,
    nextAttemptAt: delivery.status === 'pending' ? iso(delivery.nextAttemptAt) : null,
    lastStatus: delivery.lastStatus ?? null,
    lastError: delivery.lastError ?? null,
    createdAt: new Date(delivery.createdAt).toISOString(),
    finishedAt: iso(delivery.finishedAt),
  }
}

function attemptView(attempt: StoredAttempt): AttemptView {
  return {
    attempt: attempt.attempt,
    startedAt: new Date(attempt.startedAt).toISOString(),
    durationMs: attempt.durationMs,
    statusCode: attempt.statusCode ?? null,
    outcome: attempt.outcome,
    error: attempt.error ?? null,
  }
}

function parsedPayload(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}
