/**
 * `WebhookService`: everything the package does, behind one class the provider builds once.
 *
 * - **Sending** (`send`, and the event-bus bridge `handleEvent`): one pending delivery per enabled
 *   endpoint of the tenant subscribed to the event, then one queue job per delivery.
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
import type { DomainEvent, Logger } from '@strutvane/framework/contracts'
import { currentTenant, runWithTenant, sql } from '@strutvane/framework/database'
import { configError, errorFields, issue, WebhooksError } from './errors.ts'
import type { ReceiptStore } from './incoming/receipts.ts'
import { createWebhookVerifier, type WebhookVerifier } from './incoming/verifier.ts'
import { type EndpointDraft, type EndpointPatch, MAX_SUBSCRIPTIONS } from './input.ts'
import { ENDPOINT_DISABLED_EVENT, messageIdFor, PING_EVENT } from './names.ts'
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
  StoredAttempt,
  StoredDelivery,
  StoredEndpoint,
  WebhookStore,
} from './store.ts'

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
 * The event bus as this package uses it (the framework's `EventBus`, untyped by event name).
 *
 * @example
 * const bus = app.make(EventBusToken) as unknown as WebhookBus
 */
export interface WebhookBus {
  on(type: string, listener: (event: DomainEvent) => void | Promise<void>): () => void
  emit(type: string, payload: unknown, options?: { readonly tenantId?: string }): Promise<unknown>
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
  /** A new UUID, for an event sent without an id. */
  readonly ids: () => string
  readonly logger: Logger
  readonly tenancy: boolean
  /** The replay store for incoming webhooks. */
  readonly receipts: () => ReceiptStore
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
  readonly id: string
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
 * What `send()` did.
 *
 * @example
 * (await webhooks().send('invoice.paid', { id: 7 })).deliveries // 2
 */
export interface SendResult {
  readonly messageId: string
  /** New deliveries (endpoints that already had this message are not counted again). */
  readonly deliveries: number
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
   * the app. Idempotent per `options.id`: the same id never creates a second delivery for an
   * endpoint.
   *
   * @throws WebhooksError `webhooks_unknown_event`, `webhooks_tenant_required` (tenancy on, no
   * tenant), `webhooks_invalid_payload`, `webhooks_payload_too_large`, `webhooks_unavailable`
   * @example
   * await webhooks().send('invoice.paid', { id: invoice.id, total: invoice.total })
   */
  async send(
    event: string,
    data: unknown,
    options: { readonly id?: string; readonly occurredAt?: string } = {},
  ): Promise<SendResult> {
    const settings = this.#o.settings
    if (!Object.hasOwn(settings.events, event))
      throw new WebhooksError('webhooks_unknown_event', {
        message: 'This event is not in the webhook catalogue (config/webhooks.ts events).',
      })
    const definition = settings.events[event] as EventSettings
    return this.#enqueue(event, dataFor(definition, data), options, () =>
      this.#o.store.subscribed(event),
    )
  }

  /**
   * The event-bus bridge: an event listed in the catalogue (with `listen`) is sent in the tenant
   * it was emitted in: its `tenantId`, else the tenant the emitting code runs in (the bus calls
   * listeners in the emitter's context, and `bus.emit` does not copy the context's tenant onto
   * the event). In a tenancy app an event with neither is skipped (logged): there is no team
   * whose endpoints it could go to.
   *
   * @example
   * bus.on('invoice.paid', (event) => service.handleEvent(event))
   */
  async handleEvent(event: DomainEvent): Promise<void> {
    const tenant = event.tenantId ?? currentTenant()
    if (this.#o.tenancy && tenant === undefined) {
      this.#o.logger.debug('webhooks: an event without a tenant was not sent', {
        event: event.type,
        hint: 'Emit the event inside the tenant (runWithTenant) or with { tenantId }.',
      })
      return
    }
    const run = (): Promise<SendResult> =>
      this.send(event.type, event.payload, { id: event.id, occurredAt: event.occurredAt })
    try {
      await (tenant === undefined ? run() : runWithTenant(tenant, run))
    } catch (error) {
      // A listener error must not fail the code that emitted the event; it is logged instead.
      this.#o.logger.error('webhooks: an event could not be queued for delivery', {
        event: event.type,
        ...errorFields(error),
      })
    }
  }

  async #enqueue(
    event: string,
    data: unknown,
    options: { readonly id?: string; readonly occurredAt?: string },
    targets: () => Promise<StoredEndpoint[]>,
  ): Promise<SendResult> {
    this.#ready()
    const now = this.#o.now()
    const occurredAt =
      options.occurredAt !== undefined && !Number.isNaN(Date.parse(options.occurredAt))
        ? new Date(options.occurredAt).toISOString()
        : new Date(now).toISOString()
    const messageId = messageIdFor(options.id ?? this.#o.ids())
    const body = buildBody(event, occurredAt, data, this.#o.settings.delivery.maxPayloadBytes)
    const endpoints = await targets()
    const created: string[] = []
    await this.#o.store.transaction(async () => {
      for (const endpoint of endpoints) {
        const delivery = await this.#o.store.insertDelivery({
          endpointId: endpoint.id,
          event,
          messageId,
          payload: body,
          now,
        })
        if (delivery !== undefined) created.push(delivery.id)
      }
    })
    for (const id of created) await this.#dispatch(id)
    return { messageId, deliveries: created.length }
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
    const secrets = this.#secretsOf(endpoint, claimedAt)
    if (secrets === undefined)
      // An app-configuration problem, not the receiver's: most likely a worker running with a
      // different APP_KEY. Retried like any failure (so one misconfigured worker doesn't disable
      // every endpoint it touches); only the normal failure threshold disables the endpoint.
      this.#o.logger.error('webhooks: an endpoint secret could not be decrypted', {
        endpoint: endpoint.id,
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
    const seconds = DEFER_SECONDS + Math.floor((this.#o.random ?? Math.random)() * DEFER_SECONDS)
    if (!(await this.#o.store.defer(id, now, now + seconds * 1000))) return
    this.#o.logger.debug('webhooks: a delivery was deferred (tenant at its in-flight cap)', {
      delivery: id,
      seconds,
    })
  }

  /** The secrets to sign with: the current one, then the previous one while it overlaps. */
  #secretsOf(endpoint: StoredEndpoint, now: number): string[] | undefined {
    const current = this.#o.box.open(endpoint.secret)
    if (current === undefined) return undefined
    const secrets = [current]
    if (
      endpoint.previousSecret !== undefined &&
      endpoint.previousSecretUntil !== undefined &&
      endpoint.previousSecretUntil > now
    ) {
      const previous = this.#o.box.open(endpoint.previousSecret)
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
    const failures = await store.recordFailure(endpoint.id, now)
    const retry =
      verdict.kind === 'retry' &&
      attempt < settings.delivery.maxAttempts &&
      failures < settings.endpoints.disableAfterFailures
    if (retry) {
      const delay = nextDelaySeconds(
        settings.delivery.backoff,
        attempt,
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
        : failures >= settings.endpoints.disableAfterFailures
          ? verdict.error === 'secret_unreadable'
            ? 'secret_unreadable'
            : 'failures'
          : undefined
    if (reason !== undefined) await this.#disable(endpoint.id, reason, now)
  }

  async #disable(endpointId: string, reason: DisableReason, now: number): Promise<boolean> {
    const { store, logger } = this.#o
    if (!(await store.disableEndpoint(endpointId, reason, now))) return false
    const cancelled = await store.cancelPending(endpointId, now)
    logger.warn('webhooks: an endpoint was disabled', { endpoint: endpointId, reason, cancelled })
    const bus = this.#o.bus()
    if (bus !== undefined) {
      const tenant = currentTenant()
      try {
        await bus.emit(
          ENDPOINT_DISABLED_EVENT,
          { endpointId, reason },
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
      const due = await store.due(now(), limit, false)
      for (const delivery of due) await this.#dispatch(delivery.id)
      let queued = due.length
      const cap = this.#cap()
      for (let taken = 0; taken < cap; taken += 1) {
        const next = await store.takeDeferred(now())
        if (next === undefined) break
        await this.#dispatch(next)
        queued += 1
      }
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
    return { attempted, succeeded }
  }

  /**
   * Delete finished deliveries older than `retentionDays` in the current tenant (`webhooks:prune`).
   *
   * @example
   * await service.prune() // 120
   */
  async prune(): Promise<number> {
    this.#ready()
    return this.#o.store.prune(this.#o.now() - this.#o.settings.retentionDays * 86_400_000)
  }

  // ---- managing ---------------------------------------------------------------------------

  /**
   * The catalogue, for the admin API (names and descriptions; never field lists).
   *
   * @example
   * service.catalogue() // [{ name: 'invoice.paid', description: 'An invoice was paid' }]
   */
  catalogue(): { readonly name: string; readonly description: string }[] {
    return Object.values(this.#o.settings.events).map((event) => ({
      name: event.name,
      description: event.description,
    }))
  }

  /**
   * Create an endpoint with a new secret, shown once.
   *
   * @throws WebhooksError `webhooks_limit_reached`
   * @example
   * const { endpoint, secret } = await service.createEndpoint({ url, description: '', events: ['invoice.paid'] })
   */
  async createEndpoint(draft: EndpointDraft): Promise<EndpointWithSecret> {
    this.#ready()
    const { store, settings, box } = this.#o
    const cap = settings.endpoints.maxPerTenant
    const secret = generateSecret()
    const sealed = box.seal(secret)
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
        url: draft.url,
        description: draft.description,
        events: draft.events.slice(0, MAX_SUBSCRIPTIONS),
        secret: sealed,
        slot,
        now,
      })
      if (endpoint === undefined) continue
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

  /** One endpoint of the tenant. */
  async findEndpoint(id: string): Promise<EndpointView | undefined> {
    this.#ready()
    const endpoint = await this.#o.store.findEndpoint(id)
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
   * disables it by hand (pending deliveries are cancelled).
   *
   * @throws WebhooksError `webhooks_not_found`
   * @example
   * await service.updateEndpoint('3', { enabled: true })
   */
  async updateEndpoint(id: string, patch: EndpointPatch): Promise<EndpointView> {
    this.#ready()
    const { store } = this.#o
    const now = this.#o.now()
    const existing = await store.findEndpoint(id)
    if (existing === undefined) throw new WebhooksError('webhooks_not_found')
    const changes: Mutable<EndpointChanges> = {}
    if (patch.url !== undefined) changes.url = patch.url
    if (patch.description !== undefined) changes.description = patch.description
    if (patch.events !== undefined) changes.events = patch.events
    if (patch.enabled === true) {
      changes.disabled_reason = null
      changes.consecutive_failures = 0
    }
    if (Object.keys(changes).length > 0 && !(await store.updateEndpoint(id, changes, now)))
      throw new WebhooksError('webhooks_not_found')
    if (patch.enabled === false) await this.#disable(id, 'manual', now)
    return this.#mustFind(id)
  }

  /**
   * Replace an endpoint's secret. The old one keeps being sent next to the new one for
   * `secrets.overlapHours`, so the receiver can switch without dropping a message.
   *
   * @throws WebhooksError `webhooks_not_found`
   * @example
   * const { secret } = await service.rotateSecret('3')
   */
  async rotateSecret(id: string): Promise<EndpointWithSecret> {
    this.#ready()
    const { store, box, settings } = this.#o
    const now = this.#o.now()
    const existing = await store.findEndpoint(id)
    if (existing === undefined) throw new WebhooksError('webhooks_not_found')
    const secret = generateSecret()
    const overlapMs = settings.secrets.overlapHours * 3_600_000
    // An unreadable current secret is not kept as "previous": it could never sign anything.
    const keep = overlapMs > 0 && box.open(existing.secret) !== undefined
    const changes: Mutable<EndpointChanges> = {
      secret: box.seal(secret),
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
      !(await store.updateEndpoint(id, changes, now, sql`${sql.id('secret')} = ${existing.secret}`))
    ) {
      if ((await store.findEndpoint(id)) === undefined)
        throw new WebhooksError('webhooks_not_found')
      throw new WebhooksError('webhooks_conflict', {
        message: 'The secret was rotated at the same time by another request. Rotate again.',
      })
    }
    return { endpoint: await this.#mustFind(id), secret }
  }

  /**
   * Delete an endpoint with its delivery log.
   *
   * @throws WebhooksError `webhooks_not_found`
   * @example
   * await service.deleteEndpoint('3')
   */
  async deleteEndpoint(id: string): Promise<void> {
    this.#ready()
    if (!(await this.#o.store.deleteEndpoint(id))) throw new WebhooksError('webhooks_not_found')
  }

  /**
   * Send a `webhook.ping` to one enabled endpoint (whatever it subscribes to), to test it.
   *
   * @throws WebhooksError `webhooks_not_found`, `webhooks_conflict` (disabled)
   * @example
   * await service.ping('3')
   */
  async ping(id: string): Promise<SendResult> {
    this.#ready()
    const endpoint = await this.#o.store.findEndpoint(id)
    if (endpoint === undefined) throw new WebhooksError('webhooks_not_found')
    if (endpoint.disabledReason !== undefined)
      throw new WebhooksError('webhooks_conflict', {
        message: 'A disabled endpoint can’t be pinged.',
        hint: 'Enable it first (PATCH with { "enabled": true }).',
      })
    // At most one ping a minute per endpoint: each ping can hold a delivery worker for the whole
    // request timeout, so an admin pointing an endpoint at a host that never answers can't keep
    // the shared workers busy by pinging in a loop.
    const last = await this.#o.store.lastQueuedAt(endpoint.id, PING_EVENT)
    if (last !== undefined && this.#o.now() - last < PING_COOLDOWN_MS)
      throw new WebhooksError('webhooks_rate_limited')
    return this.#enqueue(PING_EVENT, { endpointId: endpoint.id }, {}, async () => [endpoint])
  }

  /** A page of the tenant's deliveries, newest first. */
  async listDeliveries(filters: {
    readonly endpointId: string | undefined
    readonly status: DeliveryStatus | undefined
    readonly event: string | undefined
    readonly cursor: string | undefined
    readonly limit: number
  }): Promise<Page<DeliveryView>> {
    this.#ready()
    const page = await this.#o.store.pageDeliveries(filters)
    return { data: page.data.map(deliveryView), nextCursor: page.nextCursor }
  }

  /** One delivery with its payload and attempts. */
  async findDelivery(id: string): Promise<DeliveryDetail | undefined> {
    this.#ready()
    const delivery = await this.#o.store.findDelivery(id)
    if (delivery === undefined) return undefined
    const attempts = await this.#o.store.attemptsOf(id, MAX_ATTEMPTS_LISTED)
    return {
      ...deliveryView(delivery),
      payload: parsedPayload(delivery.payload),
      attemptLog: attempts.map(attemptView),
    }
  }

  /**
   * Retry a failed or cancelled delivery once more, now.
   *
   * @throws WebhooksError `webhooks_not_found`, `webhooks_conflict`
   * @example
   * await service.retryDelivery('42')
   */
  async retryDelivery(id: string): Promise<DeliveryView> {
    this.#ready()
    const { store } = this.#o
    const delivery = await store.findDelivery(id)
    if (delivery === undefined) throw new WebhooksError('webhooks_not_found')
    const endpoint = await store.findEndpoint(delivery.endpointId)
    if (endpoint === undefined || endpoint.disabledReason !== undefined)
      throw new WebhooksError('webhooks_conflict')
    if (!(await store.requeue(id, this.#o.now()))) throw new WebhooksError('webhooks_conflict')
    await this.#dispatch(id)
    const found = await store.findDelivery(id)
    if (found === undefined) throw new WebhooksError('webhooks_not_found')
    return deliveryView(found)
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
    id: endpoint.id,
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
 * The API view of a delivery (without the payload).
 *
 * @example
 * deliveryView(stored).status
 */
export function deliveryView(delivery: StoredDelivery): DeliveryView {
  return {
    id: delivery.id,
    endpointId: delivery.endpointId,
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
