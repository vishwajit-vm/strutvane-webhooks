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
 *   `EventBusToken`, `PolicyRegistryToken`, `ScreenRegistryToken`, `LoggerToken`, `ClockToken`;
 *   provides `WebhookServiceToken`, `ReceiptStoreToken` (the database store, unless the app
 *   bound its own in `register()`) and reads `WebhookHttpClientToken` when bound (else its own
 *   client: never the app's `HttpClientToken`, whose allow list is not the teams').
 * - **Domain events:** listens to every catalogue event with `listen` (default), emits
 *   `webhooks.endpoint.disabled`.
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
 *
 * @module
 */
import {
  type Application,
  EncrypterToken,
  HttpClient,
  PolicyRegistryToken,
  ServiceProvider,
} from '@strutvane/framework'
import {
  ClockToken,
  EventBusToken,
  IdGeneratorToken,
  LoggerToken,
  ScreenRegistryToken,
  uuidv7,
} from '@strutvane/framework/core'
import { currentTenant } from '@strutvane/framework/database'
import { defineJob, QueueManagerToken } from '@strutvane/framework/queue'
import { webhookCommands } from './commands.ts'
import { createHandlers, type WebhookHandlers } from './http/handlers.ts'
import { DatabaseReceiptStore } from './incoming/receipts.ts'
import { WEBHOOKS_MESSAGES_EN } from './messages.ts'
import { DELIVER_JOB } from './names.ts'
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
    if (!container.has(ReceiptStoreToken))
      container.value(ReceiptStoreToken, new DatabaseReceiptStore())
    const clock = container.make(ClockToken)
    const queue = container.has(QueueManagerToken) ? container.make(QueueManagerToken) : undefined
    const job = defineJob<{ readonly id: string }>({
      name: DELIVER_JOB,
      // The package keeps its own schedule (Retry-After, the endpoint's state, the attempt log),
      // so the queue never retries an attempt by itself.
      tries: 1,
      timeout: Math.ceil(settings.delivery.timeoutMs / 1000) + 30,
      async handle(data) {
        await app.make(WebhookServiceToken).deliver(String(data.id))
      },
    })
    queue?.jobs.register(job)
    const call = (id: string) => {
      let next = job.with({ id })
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
      http: () =>
        container.has(WebhookHttpClientToken) ? app.make(WebhookHttpClientToken) : ownClient(),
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
      for (const registration of webhookScreens(
        settings.path,
        () => app.make(PolicyRegistryToken),
        tenancy,
      ))
        screens.add(registration)
    }
  }
}

export default WebhooksServiceProvider

let own: HttpClient | undefined

/**
 * The package's own client: the framework's defaults (SSRF guard on, no allow list); each
 * request adds `endpoints.allow` (src/sender.ts).
 */
function ownClient(): HttpClient {
  own ??= new HttpClient()
  return own
}

/** Does `config/tenancy.ts` say `enabled: true`? */
function tenancyOn(app: Application): boolean {
  const repository = app.configRepository
  const tenancy: unknown = repository.has('tenancy') ? repository.get('tenancy') : undefined
  return (tenancy as { readonly enabled?: unknown } | undefined)?.enabled === true
}
