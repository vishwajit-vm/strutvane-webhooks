/**
 * The admin screens `@strutvane/ui` draws (RFC-0016 `table-timeline`): the team's endpoints and
 * their delivery log. Both read the admin API, which checks the `WebhookEndpoint` policy on every
 * request; the screen's own `visible` check uses the same policy, so the sidebar entry only shows
 * for people who may use it.
 *
 * The screens are read-only: 0.5 has no form screen type (RFC-0035 §11 gap 6), so endpoints are
 * created, changed and rotated through the API (or the app's own pages).
 *
 * They live under `uiPath` (default `/webhooks`) and need `permissions.view` (default
 * `webhooks.view`), both from `config/webhooks.ts` (RFC-0035 §9).
 *
 * @module
 */
import type { PolicyRegistry } from '@strutvane/framework'
import type {
  Permission,
  ScreenRegistration,
  ScreenText,
  ScreenVisibilityContext,
  TableTimelineScreen,
} from '@strutvane/framework/contracts'
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from './http/query.ts'
import { may } from './policy.ts'
import { DEFAULT_UI_PATH } from './settings.ts'
import { DELIVERY_STATUSES } from './store.ts'

/** The package name screens are registered under. */
export const WEBHOOKS_PACKAGE = '@strutvane/webhooks'

/** The screen ids. */
export const ENDPOINTS_SCREEN_ID = 'webhooks'
export const DELIVERIES_SCREEN_ID = 'webhooks.deliveries'

function t(key: string): ScreenText {
  return { key }
}

/**
 * The endpoints screen, at `uiPath`, reading the API under `path`.
 *
 * @example
 * endpointsScreen('/api/_webhooks').list.endpoint // '/api/_webhooks/endpoints'
 */
export function endpointsScreen(
  path: string,
  uiPath: string = DEFAULT_UI_PATH,
): TableTimelineScreen<ScreenText> {
  return {
    id: ENDPOINTS_SCREEN_ID,
    type: 'table-timeline',
    typeVersion: 1,
    path: uiPath,
    title: t('webhooks.screen.title'),
    description: t('webhooks.screen.description'),
    nav: { group: t('webhooks.screen.group'), icon: 'webhook', order: 40 },
    list: {
      endpoint: `${path}/endpoints`,
      cursorParam: 'cursor',
      limitParam: 'limit',
      pageSize: { default: DEFAULT_PAGE_SIZE, max: MAX_PAGE_SIZE },
      order: 'newest-first',
    },
    rowKey: 'id',
    timeField: 'createdAt',
    columns: [
      { key: 'createdAt', label: t('webhooks.column.created'), format: 'datetime' },
      { key: 'url', label: t('webhooks.column.url'), format: 'text' },
      { key: 'description', label: t('webhooks.column.description'), format: 'text' },
      { key: 'disabledReason', label: t('webhooks.column.disabled_reason'), format: 'badge' },
      { key: 'consecutiveFailures', label: t('webhooks.column.failures'), format: 'number' },
    ],
    filters: [],
    detail: {
      endpoint: `${path}/endpoints/{id}`,
      fields: [
        { key: 'id', label: t('webhooks.field.id'), format: 'id' },
        { key: 'url', label: t('webhooks.column.url'), format: 'text' },
        { key: 'events', label: t('webhooks.field.events'), format: 'json' },
        { key: 'lastSuccessAt', label: t('webhooks.field.last_success'), format: 'datetime' },
        { key: 'lastFailureAt', label: t('webhooks.field.last_failure'), format: 'datetime' },
        {
          key: 'previousSecretUntil',
          label: t('webhooks.field.previous_secret_until'),
          format: 'datetime',
        },
      ],
    },
    links: [
      {
        from: 'row',
        label: t('webhooks.link.deliveries'),
        screen: DELIVERIES_SCREEN_ID,
        filters: { endpoint: '{id}' },
      },
    ],
  }
}

/**
 * The deliveries screen, at `uiPath/deliveries`, reading the API under `path`.
 *
 * @example
 * deliveriesScreen('/api/_webhooks').detail?.endpoint // '/api/_webhooks/deliveries/{id}'
 */
export function deliveriesScreen(
  path: string,
  uiPath: string = DEFAULT_UI_PATH,
): TableTimelineScreen<ScreenText> {
  return {
    id: DELIVERIES_SCREEN_ID,
    type: 'table-timeline',
    typeVersion: 1,
    path: `${uiPath}/deliveries`,
    title: t('webhooks.deliveries.title'),
    description: t('webhooks.deliveries.description'),
    nav: { group: t('webhooks.screen.group'), icon: 'send', order: 41 },
    list: {
      endpoint: `${path}/deliveries`,
      cursorParam: 'cursor',
      limitParam: 'limit',
      pageSize: { default: DEFAULT_PAGE_SIZE, max: MAX_PAGE_SIZE },
      order: 'newest-first',
    },
    rowKey: 'id',
    timeField: 'createdAt',
    columns: [
      { key: 'createdAt', label: t('webhooks.column.created'), format: 'datetime' },
      { key: 'event', label: t('webhooks.column.event'), format: 'text' },
      { key: 'status', label: t('webhooks.column.status'), format: 'badge' },
      { key: 'attempts', label: t('webhooks.column.attempts'), format: 'number' },
      { key: 'lastStatus', label: t('webhooks.column.last_status'), format: 'number' },
      { key: 'endpointId', label: t('webhooks.column.endpoint'), format: 'id' },
    ],
    tabs: [
      { id: 'all', label: t('webhooks.tab.all'), filters: {} },
      { id: 'failed', label: t('webhooks.tab.failed'), filters: { status: 'failed' } },
      { id: 'pending', label: t('webhooks.tab.pending'), filters: { status: 'pending' } },
    ],
    filters: [
      {
        kind: 'enum',
        param: 'status',
        label: t('webhooks.filter.status'),
        options: DELIVERY_STATUSES.map((status) => ({
          value: status,
          label: t(`webhooks.status.${status}`),
        })),
      },
      // An endpoint's public id (a UUID, 36 characters).
      { kind: 'text', param: 'endpoint', label: t('webhooks.filter.endpoint'), maxLength: 36 },
      { kind: 'text', param: 'event', label: t('webhooks.filter.event'), maxLength: 128 },
    ],
    detail: {
      endpoint: `${path}/deliveries/{id}`,
      fields: [
        { key: 'messageId', label: t('webhooks.field.message_id'), format: 'id' },
        { key: 'nextAttemptAt', label: t('webhooks.field.next_attempt'), format: 'datetime' },
        { key: 'lastError', label: t('webhooks.field.last_error'), format: 'badge' },
        { key: 'finishedAt', label: t('webhooks.field.finished'), format: 'datetime' },
        { key: 'payload', label: t('webhooks.field.payload'), format: 'json' },
        { key: 'attemptLog', label: t('webhooks.field.attempt_log'), format: 'json' },
      ],
    },
  }
}

/** What {@link webhookScreens} builds the registrations from. */
export interface WebhookScreensOptions {
  /** The admin API's path (`path` in `config/webhooks.ts`). */
  readonly path: string
  /** Where the screens live in the UI (`uiPath`, default `/webhooks`). */
  readonly uiPath: string
  /**
   * The permission the screens need (`permissions.view`, default `webhooks.view`; RFC-0016 §8
   * answer 5: the framework refuses a tenant screen with only a `visible` check). Grant it to
   * the roles that look after webhooks.
   */
  readonly permission: Permission
  readonly policies: () => PolicyRegistry
  readonly tenancy: boolean
}

/**
 * The registrations the provider adds through `ScreenRegistryToken.for('@strutvane/webhooks')`:
 * tenant screens (or any, without tenancy), shown to people with the view permission whom the
 * `WebhookEndpoint` policy also lets `viewAny`. The API's own checks still apply to every request.
 *
 * @example
 * registry.for(WEBHOOKS_PACKAGE).add(...webhookScreens({ path, uiPath, permission, policies, tenancy }))
 */
export function webhookScreens(options: WebhookScreensOptions): ScreenRegistration[] {
  const { path, uiPath, permission, policies } = options
  const visible = (context: ScreenVisibilityContext): Promise<boolean> =>
    may(policies(), 'viewAny', context.actor, {})
  const audience = options.tenancy ? 'tenant' : 'any'
  return [
    { screen: endpointsScreen(path, uiPath), permission, visible, audience },
    { screen: deliveriesScreen(path, uiPath), permission, visible, audience },
  ]
}
