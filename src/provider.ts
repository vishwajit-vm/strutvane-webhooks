/**
 * `@strutvane/webhooks/provider`: wires the webhooks package into an app. The installer lists
 * {@link WebhooksServiceProvider} in `bootstrap/providers.ts`.
 *
 * It connects to the app only through the framework's public seams (integration map):
 *
 * - **HTTP:** the admin API, added with `app.addRoutes` under `path` in the `api` middleware group
 *   (CSRF for unsafe session requests, `throttle:api`). Incoming webhooks are routes the app adds
 *   itself, with `verifiedWebhook()`.
 * - **Container tokens:** consumes `EncrypterToken`, `QueueManagerToken`,
 *   `EventBusToken`, `PolicyRegistryToken`, `ScreenRegistryToken`, `LoggerToken`, `ClockToken`,
 *   `PermissionProviderToken` (catalogue events that name a `permission`);
 *   provides `WebhookServiceToken`, `ReceiptStoreToken` (the database store, unless the app
 *   bound its own in `register()`) and reads `WebhookHttpClientToken` when bound (else its own
 *   client: never the app's `HttpClientToken`, whose allow list is not the teams').
 * - **Domain events:** listens to every catalogue event with `listen` (default), emits
 *   `webhooks.endpoint.disabled`. Bridged events are at most once until the framework's outbox
 *   ships; `webhooks().send()` inside the app's transaction is the guaranteed path.
 * - **Queue:** the `webhooks.deliver` job on `delivery.queue` (default `webhooks`). Its payload is
 *   only `{ deliveryId, tenantId }` (never the body, URL or secret), and it runs the delivery
 *   inside that tenant.
 * - **Commands and schedule:** `webhooks:retry` (every minute), `webhooks:prune` (daily). With
 *   tenancy on they visit every tenant that registered an endpoint (`webhook_tenants`).
 * - **Screens:** the endpoints and deliveries screens for `@strutvane/ui` (framework 0.5).
 *
 * Failure scenarios:
 * - **Invalid `config/webhooks.ts`:** the boot fails naming the setting.
 * - **No app key (no encrypter):** creating an endpoint fails; sending fails closed per delivery.
 * - **The tables are not migrated, or lack the tenant column in a tenancy app:** every request
 *   answers `503 webhooks_unavailable` (logged); events are not queued (logged).
 * - **No queue:** each delivery is attempted at once in the emitting process; the sweep retries.
 * - **A bad `endpoints.allow` entry:** the boot fails (the delivery client is built at boot).
 * - **`endpoints.allowHttp` outside `local`, or `NODE_TLS_REJECT_UNAUTHORIZED=0`:** one boot
 *   warning each (RFC-0035 §16 Q6): payloads would cross the network unencrypted, or TLS
 *   certificates would go unchecked for the whole process.
 *
 * @module
 */
import {
  type Application,
  EncrypterToken,
  type HttpClient,
  PolicyRegistryToken,
  ServiceProvider,
} from '@strutvane/framework'
import type { Logger } from '@strutvane/framework/contracts'
import {
  ClockToken,
  EventBusToken,
  IdGeneratorToken,
  LoggerToken,
  PermissionProviderToken,
  ScreenRegistryToken,
  uuidv7,
} from '@strutvane/framework/core'
import { currentTenant, runWithTenant } from '@strutvane/framework/database'
import { defineJob, QueueManagerToken } from '@strutvane/framework/queue'
import { createDeliveryClient } from './client.ts'
import { webhookCommands } from './commands.ts'
import { createHandlers, type WebhookHandlers } from './http/handlers.ts'
import { DatabaseReceiptStore } from './incoming/receipts.ts'
import { WEBHOOKS_MESSAGES_EN } from './messages.ts'
import { DELIVER_JOB, isTenantId } from './names.ts'
import { WEBHOOKS_PACKAGE, webhookScreens } from './screens.ts'
import { SecretBox } from './secrets.ts'
import { type DeliveryJobs, type WebhookBus, WebhookService } from './service.ts'
import { CONFIG_KEY, resolveSettings, type WebhooksSettings } from './settings.ts'
import { WebhookStore } from './store.ts'
import { ReceiptStoreToken, WebhookHttpClientToken, WebhookServiceToken } from './tokens.ts'

export { ReceiptStoreToken, WebhookHttpClientToken, WebhookServiceToken } from './tokens.ts'

/**
 * The service provider (see the module docs).
 *
 * @example
 * // bootstrap/providers.ts
 * const providers: readonly AnyProvider[] = [AppServiceProvider, WebhooksServiceProvider]
 */
export class WebhooksServiceProvider extends ServiceProvider {
  #settings: WebhooksSettings | undefined

  /** The resolved settings (after `register()`). */
  get settings(): WebhooksSettings | undefined {
    return this.#settings
  }

  override register(app: Application): void {
    const repository = app.configRepository
    const settings = resolveSettings(
      repository.has(CONFIG_KEY) ? repository.get(CONFIG_KEY) : undefined,
      { appUrl: appUrlOf(app) },
    )
    this.#settings = settings
    app.addMessages(WEBHOOKS_MESSAGES_EN)
    const tenancy = tenancyOn(app)
    if (settings.routes) {
      // Resolved on the first request: the logger and the policy registry are bound by then.
      let handlers: WebhookHandlers | undefined
      const ready = (): WebhookHandlers => {
        handlers ??= createHandlers({
          service: () => app.make(WebhookServiceToken),
          policies: () => app.make(PolicyRegistryToken),
          logger: app.make(LoggerToken).child({ module: 'webhooks' }),
          tenancy,
        })
        return handlers
      }
      app.addRoutes(
        (router) => {
          router.get('/events', (ctx) => ready().events(ctx)).name('webhooks.events')
          router
            .get('/endpoints', (ctx) => ready().listEndpoints(ctx))
            .name('webhooks.endpoints.index')
          router
            .post('/endpoints', (ctx) => ready().createEndpoint(ctx))
            .name('webhooks.endpoints.store')
          router
            .get('/endpoints/{id}', (ctx) => ready().showEndpoint(ctx))
            .name('webhooks.endpoints.show')
          router
            .patch('/endpoints/{id}', (ctx) => ready().updateEndpoint(ctx))
            .name('webhooks.endpoints.update')
          router
            .delete('/endpoints/{id}', (ctx) => ready().deleteEndpoint(ctx))
            .name('webhooks.endpoints.destroy')
          router
            .post('/endpoints/{id}/rotate', (ctx) => ready().rotateSecret(ctx))
            .name('webhooks.endpoints.rotate')
          router
            .post('/endpoints/{id}/ping', (ctx) => ready().ping(ctx))
            .name('webhooks.endpoints.ping')
          router
            .get('/deliveries', (ctx) => ready().listDeliveries(ctx))
            .name('webhooks.deliveries.index')
          router
            .get('/deliveries/{id}', (ctx) => ready().showDelivery(ctx))
            .name('webhooks.deliveries.show')
          router
            .post('/deliveries/{id}/retry', (ctx) => ready().retryDelivery(ctx))
            .name('webhooks.deliveries.retry')
        },
        { prefix: settings.path, group: 'api' },
      )
    }
    for (const command of webhookCommands({
      service: () => app.make(WebhookServiceToken),
      receipts: () =>
        app.container.has(ReceiptStoreToken) ? app.make(ReceiptStoreToken) : undefined,
      run: (work) => app.run(work),
      now: () => app.make(ClockToken).now(),
      tenancy,
      logger: () => app.make(LoggerToken).child({ module: 'webhooks' }),
    }))
      app.addCommand(command)
    // With tenancy on, both visit every tenant on the package's own list (src/commands.ts).
    app.addSchedule((schedule) => {
      // One run at a time, on one server: a slow run (many tenants, the sync queue) must not
      // pile up behind itself, and several app servers must not sweep the same tenants.
      schedule.command('webhooks:retry').everyMinute().withoutOverlapping(10).onOneServer()
      schedule.command('webhooks:prune').daily().withoutOverlapping(60).onOneServer()
    })
  }

  override boot(app: Application): void {
    const settings = this.#settings ?? resolveSettings(undefined)
    const container = app.container
    const logger = container.make(LoggerToken).child({ module: 'webhooks' })
    const tenancy = tenancyOn(app)
    warnAboutTransport(app, settings, logger)
    // Built now, not on the first delivery: a bad allow-list entry stops the boot.
    const own = createDeliveryClient({
      ports: settings.endpoints.ports,
      allow: settings.endpoints.allow,
      appHost: settings.endpoints.appHost,
      timeoutMs: settings.delivery.timeoutMs,
      maxResponseBytes: settings.delivery.maxResponseBytes,
    })
    if (!container.has(ReceiptStoreToken))
      container.value(ReceiptStoreToken, new DatabaseReceiptStore())
    const clock = container.make(ClockToken)
    const queue = container.has(QueueManagerToken) ? container.make(QueueManagerToken) : undefined
    const deliveryLogger = logger
    const job = defineJob<DeliveryJobData>({
      name: DELIVER_JOB,
      // The package keeps its own schedule (Retry-After, the endpoint's state, the attempt log),
      // so the queue never retries an attempt by itself.
      tries: 1,
      timeout: deliveryJobTimeout(settings.delivery.timeoutMs),
      async handle(data, ctx) {
        await runDeliveryJob(data, ctx.tenantId, {
          tenancy,
          logger: deliveryLogger,
          deliver: (id) => app.make(WebhookServiceToken).deliver(id),
        })
      },
    })
    queue?.jobs.register(job)
    const call = (id: string) => {
      // Ids only: the body, the URL and the secret stay in the database, never on the queue.
      const tenant = currentTenant()
      let next = job.with(
        tenant === undefined ? { deliveryId: id } : { deliveryId: id, tenantId: tenant },
      )
      if (settings.delivery.connection !== undefined)
        next = next.onConnection(settings.delivery.connection)
      return next.onQueue(settings.delivery.queue)
    }
    const jobs: DeliveryJobs = {
      async now(id) {
        if (queue === undefined) await app.make(WebhookServiceToken).deliver(id)
        else await call(id).afterCommit().dispatch()
      },
      async later(id, seconds) {
        await call(id).delay(seconds).dispatch()
      },
      delays() {
        if (queue === undefined) return false
        try {
          return queue.connection(settings.delivery.connection).driver !== undefined
        } catch {
          return false
        }
      },
    }
    const service = new WebhookService({
      settings,
      store: new WebhookStore({ tenant: () => currentTenant() }),
      box: new SecretBox(() => app.make(EncrypterToken)),
      // Never the app's HttpClientToken (its allow list is the app's, not the teams'): see
      // WebhookHttpClientToken.
      http: (): HttpClient =>
        container.has(WebhookHttpClientToken) ? app.make(WebhookHttpClientToken) : own,
      bus: () =>
        container.has(EventBusToken)
          ? (app.make(EventBusToken) as unknown as WebhookBus)
          : undefined,
      jobs,
      now: () => clock.now(),
      ids: () => (container.has(IdGeneratorToken) ? app.make(IdGeneratorToken)() : uuidv7()),
      logger,
      tenancy,
      receipts: () => app.make(ReceiptStoreToken),
      permissions: () =>
        container.has(PermissionProviderToken) ? app.make(PermissionProviderToken) : undefined,
    })
    container.value(WebhookServiceToken, service)
    if (container.has(EventBusToken)) {
      const bus = app.make(EventBusToken) as unknown as WebhookBus
      for (const event of Object.values(settings.events))
        if (event.listen)
          bus.on(event.name, (domainEvent) => app.run(() => service.handleEvent(domainEvent)))
    }
    if (container.has(ScreenRegistryToken) && settings.routes) {
      const screens = container.make(ScreenRegistryToken).for(WEBHOOKS_PACKAGE)
      for (const registration of webhookScreens({
        path: settings.path,
        uiPath: settings.uiPath,
        permission: settings.permissions.view,
        policies: () => app.make(PolicyRegistryToken),
        tenancy,
      }))
        screens.add(registration)
    }
  }
}

export default WebhooksServiceProvider

/**
 * The longest delivery job timeout, in seconds. The framework refuses to dispatch a job whose
 * timeout doesn't stay 5 s below its connection's `retryAfter` (default 90 s), so it is 80: a
 * fresh app's `database` or `redis` connection takes every delivery job, whatever
 * `delivery.timeoutMs` is.
 */
export const DELIVERY_JOB_MAX_TIMEOUT_SECONDS = 80

/**
 * The delivery job's timeout for an attempt timeout: the attempt (`delivery.timeoutMs`, which
 * already includes DNS) plus 30 s for the database work around it, at most
 * {@link DELIVERY_JOB_MAX_TIMEOUT_SECONDS}. At the longest attempt (60 s) that still leaves 20 s.
 * Without the cap, a `timeoutMs` above 54 s made every dispatch fail
 * (`queue_timeout_not_below_retry_after`), and deliveries waited for the `webhooks:retry` sweep.
 *
 * @example
 * deliveryJobTimeout(15_000) // 45
 * deliveryJobTimeout(60_000) // 80
 */
export function deliveryJobTimeout(timeoutMs: number): number {
  return Math.min(DELIVERY_JOB_MAX_TIMEOUT_SECONDS, Math.ceil(timeoutMs / 1000) + 30)
}

/**
 * The `webhooks.deliver` job's payload: the delivery's id and its tenant, nothing else (RFC-0035
 * §6.1 step 2). The body, the URL and the secret never travel through the queue backend.
 *
 * @example
 * const data: DeliveryJobData = { deliveryId: '42', tenantId: '0193b2a4-c0de-7000-8000-00000000000a' }
 */
export interface DeliveryJobData {
  readonly deliveryId: string
  /** The tenant the delivery belongs to (tenancy apps). */
  readonly tenantId?: string
}

/**
 * Run one delivery job: the delivery inside the tenant its payload names. Fails closed, logged at
 * warning level and without an attempt (the sweep still sees the delivery in its own tenant), when
 * the payload is malformed, a tenancy app's job names no valid tenant, or the queue restored a
 * different tenant than the payload names.
 *
 * @example
 * await runDeliveryJob({ deliveryId: '42', tenantId }, ctx.tenantId, { tenancy, logger, deliver })
 */
export async function runDeliveryJob(
  data: unknown,
  restored: string | undefined,
  options: {
    readonly tenancy: boolean
    readonly logger: Logger
    readonly deliver: (deliveryId: string) => Promise<unknown>
  },
): Promise<void> {
  const fields = (typeof data === 'object' && data !== null ? data : {}) as {
    readonly deliveryId?: unknown
    readonly tenantId?: unknown
  }
  const id = fields.deliveryId
  if (typeof id !== 'string' || !/^[1-9][0-9]{0,15}$/.test(id)) {
    options.logger.warn('webhooks: a delivery job with a malformed payload was skipped')
    return
  }
  if (!options.tenancy) {
    await options.deliver(id)
    return
  }
  const tenant = fields.tenantId
  if (!isTenantId(tenant)) {
    options.logger.warn('webhooks: a delivery job without a valid tenant was skipped', {
      delivery: id,
      hint: 'webhooks:retry sends the delivery inside its tenant.',
    })
    return
  }
  const target = tenant.toLowerCase()
  if (restored !== undefined && restored.toLowerCase() !== target) {
    options.logger.warn('webhooks: a delivery job’s tenant differs from the queue’s; skipped', {
      delivery: id,
    })
    return
  }
  await runWithTenant(target, () => options.deliver(id))
}

/** `config/app.ts` `url` (else `APP_URL`): its host is refused as an endpoint host. */
function appUrlOf(app: Application): string | undefined {
  const repository = app.configRepository
  const url: unknown = repository.has('app.url') ? repository.get('app.url') : app.env('APP_URL')
  return typeof url === 'string' && url !== '' ? url : undefined
}

/**
 * The boot warnings about how deliveries travel (RFC-0035 §16 Q6). Signatures prove who sent a
 * payload but don't hide it, so `http:` endpoints belong in local development only; and
 * `NODE_TLS_REJECT_UNAUTHORIZED=0` turns certificate checks off for every TLS connection of the
 * process, deliveries included (the package never relaxes TLS itself).
 */
function warnAboutTransport(app: Application, settings: WebhooksSettings, logger: Logger): void {
  const environment = app.environment
  if (settings.endpoints.allowHttp && environment !== 'local')
    logger.warn('webhooks: endpoints.allowHttp is on outside the local environment', {
      environment,
      hint: 'Set endpoints.allowHttp to false in config/webhooks.ts: http endpoints send payloads unencrypted.',
    })
  if (app.env('NODE_TLS_REJECT_UNAUTHORIZED') === '0')
    logger.warn('webhooks: NODE_TLS_REJECT_UNAUTHORIZED=0 turns off TLS certificate checks', {
      hint: 'Remove NODE_TLS_REJECT_UNAUTHORIZED from the environment: deliveries could be intercepted.',
    })
}

/** Does `config/tenancy.ts` say `enabled: true`? */
function tenancyOn(app: Application): boolean {
  const repository = app.configRepository
  const tenancy: unknown = repository.has('tenancy') ? repository.get('tenancy') : undefined
  return (tenancy as { readonly enabled?: unknown } | undefined)?.enabled === true
}
