/**
 * The admin API's handlers (mounted under `path`, default `/api/_webhooks`, in the `api` group:
 * sessions with CSRF for unsafe methods, or bearer tokens, and `throttle:api`).
 *
 * Every route answers in the same order, so its answers can't be used to probe:
 *
 * 1. no signed-in user: `401`;
 * 2. tenancy on and no team: `403 webhooks_tenant_required`;
 * 3. the policy's `viewAny` denies: `403` (before any lookup, so ids of other teams and ids that
 *    don't exist look alike);
 * 4. the `{id}` isn't a public id (a UUID): `400 webhooks_invalid_query`; the endpoint or
 *    delivery isn't the team's: `404` (the ORM's tenant scope and, on PostgreSQL, row-level
 *    security only find the team's own rows). Ids in URLs, filters and cursors are always the
 *    public UUIDv7 ids, never auto-increment ones (which would show a team's volume);
 * 5. the ability for a change denies: `403`.
 *
 * Subscribing an endpoint to an event whose catalogue entry names a `permission` (on create, a
 * PATCH that adds the event, or a PATCH that moves the endpoint to a new URL, which sends all its
 * events to a new receiver) also needs that permission from the app's `PermissionProvider`:
 * otherwise `422` with an `event_not_permitted` issue per event, after the policy's `create`
 * allowed the draft. `GET /events` lists only the events the actor may subscribe to; retrying a
 * delivery of such an event needs the permission too (`403`), and a delivery's payload is shown
 * only with it (`payload: null`, `payloadHidden: true` otherwise).
 *
 * An unexpected error is logged by name and code (never its message, which may quote data) and
 * answers `503 webhooks_unavailable`.
 *
 * @module
 */
import type { AuthUser, HttpContext, PolicyRegistry } from '@strutvane/framework'
import type { Actor, ListResult, Logger, ValidationIssue } from '@strutvane/framework/contracts'
import { currentTenant } from '@strutvane/framework/database'
import { errorFields, invalid, issue, isTenantRequired, isWebhooksError } from '../errors.ts'
import { checkCreate, checkRotate, checkUpdate } from '../input.ts'
import { may } from '../policy.ts'
import type { WebhookService } from '../service.ts'
import { isPlainObject } from '../settings.ts'
import { parseDeliveriesQuery, parseEndpointsQuery, parseNoQuery, parsePathId } from './query.ts'
import { json, problem, problemFrom } from './respond.ts'

/** What the handlers are built from. */
export interface HandlerOptions {
  readonly service: () => WebhookService
  readonly policies: () => PolicyRegistry
  readonly logger: Logger
  readonly tenancy: boolean
}

/**
 * The handlers, one per route.
 *
 * @example
 * router.get('/endpoints', (ctx) => handlers.listEndpoints(ctx))
 */
export interface WebhookHandlers {
  events(ctx: HttpContext): Promise<Response>
  listEndpoints(ctx: HttpContext): Promise<Response>
  createEndpoint(ctx: HttpContext): Promise<Response>
  showEndpoint(ctx: HttpContext): Promise<Response>
  updateEndpoint(ctx: HttpContext): Promise<Response>
  deleteEndpoint(ctx: HttpContext): Promise<Response>
  rotateSecret(ctx: HttpContext): Promise<Response>
  ping(ctx: HttpContext): Promise<Response>
  listDeliveries(ctx: HttpContext): Promise<Response>
  showDelivery(ctx: HttpContext): Promise<Response>
  retryDelivery(ctx: HttpContext): Promise<Response>
}

/**
 * Build the handlers (see the module docs).
 *
 * @example
 * const handlers = createHandlers({ service, policies, logger, tenancy })
 */
export function createHandlers(options: HandlerOptions): WebhookHandlers {
  const serve = async (
    ctx: HttpContext,
    work: (user: AuthUser, registry: PolicyRegistry, service: WebhookService) => Promise<Response>,
  ): Promise<Response> => {
    try {
      if (ctx.user === null) return problem('webhooks_unauthenticated')
      if (options.tenancy && currentTenant() === undefined)
        return problem('webhooks_tenant_required')
      const registry = options.policies()
      if (!(await may(registry, 'viewAny', ctx.user, {}))) return problem('webhooks_forbidden')
      return await work(ctx.user, registry, options.service())
    } catch (error) {
      if (isWebhooksError(error)) return problemFrom(error)
      if (isTenantRequired(error)) return problem('webhooks_tenant_required')
      if (isRequestError(error)) throw error
      options.logger.warn('webhooks: a request failed', errorFields(error))
      return problem('webhooks_unavailable')
    }
  }

  /**
   * The endpoint in the URL (the team's own), or the same 404 for every other reason. The `{id}`
   * is its public id: a malformed one is a 400 before any lookup.
   */
  const endpointOf = (ctx: HttpContext, service: WebhookService) =>
    service.findEndpoint(parsePathId(ctx.param('id')))

  /**
   * Refuse the events of `events` that `user` may not subscribe to (a `permission` the app's
   * PermissionProvider doesn't grant), one `event_not_permitted` issue each at its index in
   * `listed`.
   */
  const checkPermitted = async (
    service: WebhookService,
    user: AuthUser,
    events: readonly string[],
    listed: readonly string[],
  ): Promise<void> => {
    const refused = await service.notPermitted(actorOf(user), events)
    if (refused.length === 0) return
    const issues: ValidationIssue[] = refused.map((name) =>
      issue(['events', listed.indexOf(name)], 'event_not_permitted', {}, 'event'),
    )
    throw invalid(issues)
  }

  const objectBody = async (ctx: HttpContext): Promise<Readonly<Record<string, unknown>>> => {
    const body: unknown = await ctx.body()
    if (!isPlainObject(body)) throw invalid([issue([], 'invalid_type', {}, 'request body')])
    return body
  }

  return {
    events: (ctx) =>
      serve(ctx, async (_user, _registry, service) => {
        parseNoQuery(ctx.query)
        return json(200, { data: await service.catalogue(actorOf(ctx.user)) })
      }),
    listEndpoints: (ctx) =>
      serve(ctx, async (_user, _registry, service) => {
        const query = parseEndpointsQuery(ctx.query)
        return json(
          200,
          listResult(await service.listEndpoints(query.cursor, query.limit), query.limit),
        )
      }),
    createEndpoint: (ctx) =>
      serve(ctx, async (user, registry, service) => {
        parseNoQuery(ctx.query)
        // The policy sees the would-be endpoint (its URL and events), so the body is checked first.
        const draft = checkCreate(await objectBody(ctx), service.settings)
        if (!(await may(registry, 'create', user, draft))) return problem('webhooks_forbidden')
        await checkPermitted(service, user, draft.events, draft.events)
        const created = await service.createEndpoint(draft, actorOf(user))
        return json(201, { data: created.endpoint, secret: created.secret })
      }),
    showEndpoint: (ctx) =>
      serve(ctx, async (_user, _registry, service) => {
        parseNoQuery(ctx.query)
        const endpoint = await endpointOf(ctx, service)
        if (endpoint === undefined) return problem('webhooks_not_found')
        return json(200, { data: endpoint })
      }),
    updateEndpoint: (ctx) =>
      serve(ctx, async (user, registry, service) => {
        parseNoQuery(ctx.query)
        const endpoint = await endpointOf(ctx, service)
        if (endpoint === undefined) return problem('webhooks_not_found')
        if (!(await may(registry, 'update', user, endpoint))) return problem('webhooks_forbidden')
        const patch = checkUpdate(await objectBody(ctx), service.settings)
        // A new URL or new events make a new draft: the rules the app wrote in `create` (allowed
        // hosts, events only some roles may subscribe to) apply to it too, or PATCH would get
        // around them.
        if (patch.url !== undefined || patch.events !== undefined) {
          const draft = {
            url: patch.url ?? endpoint.url,
            description: patch.description ?? endpoint.description,
            events: patch.events ?? endpoint.events,
          }
          if (!(await may(registry, 'create', user, draft))) return problem('webhooks_forbidden')
        }
        // A new URL sends every event of the endpoint to a new receiver: a new export of each, so
        // all of them need their permission. Otherwise only the events the PATCH adds do (the
        // endpoint already delivered the rest to the same receiver).
        const events = patch.events ?? endpoint.events
        if (patch.url !== undefined && patch.url !== endpoint.url)
          await checkPermitted(service, user, events, events)
        else if (patch.events !== undefined) {
          const added = patch.events.filter((name) => !endpoint.events.includes(name))
          await checkPermitted(service, user, added, patch.events)
        }
        return json(200, { data: await service.updateEndpoint(endpoint.id, patch, actorOf(user)) })
      }),
    deleteEndpoint: (ctx) =>
      serve(ctx, async (user, registry, service) => {
        parseNoQuery(ctx.query)
        const endpoint = await endpointOf(ctx, service)
        if (endpoint === undefined) return problem('webhooks_not_found')
        if (!(await may(registry, 'delete', user, endpoint))) return problem('webhooks_forbidden')
        await service.deleteEndpoint(endpoint.id, actorOf(user))
        return json(204, null)
      }),
    rotateSecret: (ctx) =>
      serve(ctx, async (user, registry, service) => {
        parseNoQuery(ctx.query)
        const endpoint = await endpointOf(ctx, service)
        if (endpoint === undefined) return problem('webhooks_not_found')
        if (!(await may(registry, 'update', user, endpoint))) return problem('webhooks_forbidden')
        // The body is optional: none at all rotates with the overlap; otherwise it must be JSON
        // with exactly the allowed members ({ "keepPrevious": false } revokes the old secret).
        const options = checkRotate(ctx.request.body === null ? {} : await objectBody(ctx))
        const rotated = await service.rotateSecret(endpoint.id, options, actorOf(user))
        return json(200, { data: rotated.endpoint, secret: rotated.secret })
      }),
    ping: (ctx) =>
      serve(ctx, async (user, registry, service) => {
        parseNoQuery(ctx.query)
        const endpoint = await endpointOf(ctx, service)
        if (endpoint === undefined) return problem('webhooks_not_found')
        if (!(await may(registry, 'update', user, endpoint))) return problem('webhooks_forbidden')
        return json(202, { data: await service.ping(endpoint.id) })
      }),
    listDeliveries: (ctx) =>
      serve(ctx, async (_user, _registry, service) => {
        const query = parseDeliveriesQuery(ctx.query)
        return json(200, listResult(await service.listDeliveries(query), query.limit))
      }),
    showDelivery: (ctx) =>
      serve(ctx, async (_user, _registry, service) => {
        parseNoQuery(ctx.query)
        const delivery = await service.findDelivery(parsePathId(ctx.param('id')))
        if (delivery === undefined) return problem('webhooks_not_found')
        // The payload of an event with a `permission` is that event's data: shown only to people
        // who may subscribe to it (viewAny alone shows the log row, not the data).
        const hidden = (await service.notPermitted(actorOf(ctx.user), [delivery.event])).length > 0
        return json(200, {
          data: hidden
            ? { ...delivery, payload: null, payloadHidden: true }
            : { ...delivery, payloadHidden: false },
        })
      }),
    retryDelivery: (ctx) =>
      serve(ctx, async (user, registry, service) => {
        parseNoQuery(ctx.query)
        const delivery = await service.findDelivery(parsePathId(ctx.param('id')))
        if (delivery === undefined) return problem('webhooks_not_found')
        const endpoint = await service.findEndpoint(delivery.endpointId)
        if (endpoint === undefined) return problem('webhooks_not_found')
        if (!(await may(registry, 'update', user, endpoint))) return problem('webhooks_forbidden')
        // A retry re-sends the event's data: it needs the event's permission like subscribing.
        if ((await service.notPermitted(actorOf(user), [delivery.event])).length > 0)
          return problem('webhooks_forbidden')
        return json(202, { data: await service.retryDelivery(delivery.id) })
      }),
  }
}

/**
 * The request's user as the `Actor` a `PermissionProvider` expects. The framework's `ctx.user` is
 * the actor the auth hook resolved (`AuthUser` is `Actor` unless the app augments the user
 * registry, which only narrows what its own code sees).
 */
function actorOf(user: AuthUser | null): Actor | null {
  return user as Actor | null
}

/** The framework's list shape (RFC-0016 §3.5), which the admin screens read. */
function listResult<T>(
  page: { readonly data: readonly T[]; readonly nextCursor: string | null },
  limit: number,
): ListResult<T> {
  return {
    data: page.data,
    meta: {
      page: {
        size: limit,
        hasMore: page.nextCursor !== null,
        ...(page.nextCursor === null ? {} : { nextCursor: page.nextCursor }),
      },
    },
  }
}

/** A 4xx the framework raised about the request itself (415, 413, malformed JSON). */
function isRequestError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const status = (error as { readonly status?: unknown }).status
  return typeof status === 'number' && status >= 400 && status < 500
}
