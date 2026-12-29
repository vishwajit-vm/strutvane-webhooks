/**
 * The files `node strut install:webhooks` writes into an app: `config/webhooks.ts`, the endpoint
 * policy and the migration for the webhook tables. The app owns them afterwards (the Laravel way).
 *
 * The migration's file name carries a fixed timestamp, so installing twice (or in any order with
 * other packages) never creates a second copy: the installer only writes it when it is missing.
 *
 * @module
 */
import {
  ATTEMPT_NUMBER_INDEX,
  COLUMN_NAME,
  DELIVERY_MESSAGE_INDEX,
  DELIVERY_UUID_INDEX,
  ENDPOINT_SLOT_INDEX,
  ENDPOINT_UUID_INDEX,
  RECEIPT_INDEX,
  TENANT_KEY_INDEX,
} from '../names.ts'

/** Where the installer writes the config file, relative to the app root. */
export const CONFIG_PATH = 'config/webhooks.ts'

/** Where the installer writes the endpoint policy. */
export const POLICY_PATH = 'app/policies/webhook-endpoint.policy.ts'

/** The migration's file name (without folder). */
export const MIGRATION_FILE_NAME = '2026_12_28_000100_create_webhook_tables.ts'

/** Where the installer writes the migration, relative to the app root. */
export const MIGRATION_PATH: string = `database/migrations/${MIGRATION_FILE_NAME}`

/**
 * The config file's source: plain data, so it can be cached with `node strut config:cache`.
 *
 * @example
 * await fs.write(CONFIG_PATH, CONFIG_SOURCE)
 */
export const CONFIG_SOURCE: string = `// Webhooks (@strutvane/webhooks): signed outgoing webhooks (Standard Webhooks 1.0.0) and
// verification of incoming ones. Who may manage endpoints: app/policies/webhook-endpoint.policy.ts
// (nobody until you say who).
import { defineConfig } from '@strutvane/framework'

export default defineConfig(() => ({
  /**
   * The events teams can subscribe their endpoints to. Nothing else is ever sent.
   * - A model event (post.created) sends only the record's id, unless you list fields.
   * - Guaranteed delivery: call webhooks().send('invoice.paid', data, { idempotencyKey })
   *   inside the transaction that makes the change. Listed events emitted on the event bus
   *   are also sent by themselves, but at most once (an event is lost if the process dies
   *   right after it was emitted), until the framework's outbox ships.
   * - A subscription sends every listed field of every such event in the team, for as long
   *   as the endpoint exists: give events whose data some members may not read a permission
   *   (only members your PermissionProvider grants it may subscribe to them).
   * - Bus events reach a team only with { tenantId } on the emit; tenant: 'context' also
   *   takes the tenant the emitting code runs in.
   * For example:
   *   'invoice.paid': { description: 'An invoice was paid', fields: ['id', 'total', 'currency'] },
   *   'post.created': { description: 'A post was published', fields: ['id', 'title'] },
   *   'payroll.run': { fields: ['id', 'total'], permission: 'payroll.view' },
   */
  events: {},
  delivery: {
    /** The longest one attempt may take, in milliseconds. */
    timeoutMs: 15_000,
    /** Attempts in total before a delivery fails. */
    maxAttempts: 10,
    /** The largest body sent, in bytes. */
    maxPayloadBytes: 65_536,
    /** The most of a receiver's response read (then thrown away), in bytes (1 KiB to 4 MiB). */
    maxResponseBytes: 1_048_576,
    /**
     * The queue the delivery jobs go to: their own, so slow receivers hold only the workers
     * you run for it (node strut queue:work --queue=webhooks). A job holds only the delivery
     * id and the team, never the body, the URL or the secret. Optionally a connection too.
     */
    queue: 'webhooks',
    // connection: 'database',
    /**
     * Attempts one team may have in flight at once (0: no limit; default 10 with tenancy, no
     * limit without). Over it, deliveries wait instead of holding more queue workers, so a
     * team's slow receivers can't hold up everyone else's webhooks: a burst queues jobs only
     * for the free slots, and the rest are handed on as attempts finish. Approximate under
     * heavy concurrency on PostgreSQL (a burst can briefly pass it by a few attempts).
     */
    // maxInFlightPerTenant: 10,
  },
  endpoints: {
    /** The most endpoints one team may register. */
    maxPerTenant: 25,
    /**
     * An endpoint is disabled after this many failed attempts in a row, once at least
     * disableAfterHours (1 to 720) have also passed since its last success (or since it was
     * registered), so a short outage at a busy endpoint never disables it.
     */
    disableAfterFailures: 30,
    disableAfterHours: 24,
    /**
     * Allow http: endpoints (local development only: payloads cross the network unencrypted,
     * and the app logs a warning at boot outside the local environment).
     */
    allowHttp: false,
    /**
     * The only ports deliveries connect to (default [443], plus 80 when allowHttp is true).
     * Checked when an endpoint is saved and again before every attempt.
     */
    // ports: [443],
    /**
     * Internal ranges or hosts endpoints may reach despite the SSRF guard (CIDR ranges, host
     * names, *.domain). Empty: only public addresses. Every team's endpoints can reach what is
     * listed here, so list only receivers meant for all of them, never internal services.
     */
    allow: [],
  },
  /**
   * Hours a rotated-out secret is still sent next to the new one (POST …/rotate with
   * { "keepPrevious": false } revokes it at once). Secrets are encrypted with APP_KEY: after
   * rotating the key (the old one kept in APP_PREVIOUS_KEYS), run node strut webhooks:reseal.
   */
  secrets: { overlapHours: 24 },
  /** Days finished deliveries are kept (webhooks:prune). */
  retentionDays: 30,
  /**
   * Days finished deliveries keep their payload (the signed body, which may hold customer data);
   * webhooks:prune nulls it after that. Such a delivery stays in the log but can't be retried.
   */
  payloadRetentionDays: 7,
  /**
   * Senders whose webhooks you receive, for verifiedWebhook('<source>', handler). Read secrets
   * from .env, for example:
   *   billing: { secrets: [env.string('BILLING_WEBHOOK_SECRET', '')] },
   * (and use defineConfig((env) => ({ … })) above).
   */
  incoming: {},
  path: '/api/_webhooks',
  /**
   * The admin screens (@strutvane/ui): where they live, and the permission they need (grant it to
   * the roles that look after webhooks; the WebhookEndpoint policy's viewAny applies too).
   */
  uiPath: '/webhooks',
  permissions: { view: 'webhooks.view' },
}))
`

/**
 * The endpoint policy's source: denies everyone until the app says who manages webhooks.
 *
 * @example
 * await fs.write(POLICY_PATH, POLICY_SOURCE)
 */
export const POLICY_SOURCE: string = `// Who may manage the team's webhook endpoints (@strutvane/webhooks). Deny by default: nobody may,
// until you say who. Endpoints receive your team's data, so keep this to admins.
import type { AuthUser } from '@strutvane/framework'

interface EndpointDraft {
  readonly url: string
  readonly description: string
  readonly events: readonly string[]
}

export default class WebhookEndpointPolicy {
  /**
   * See the events, the endpoints (with their full URLs, query included) and the delivery log
   * (with every payload sent). A broad grant: keep it to people who may see that data.
   */
  viewAny(user: AuthUser | null): boolean {
    // For example: return user !== null && user.roles.includes('admin')
    void user
    return false
  }

  /**
   * Register an endpoint (the draft has its URL and events). Also asked when an update changes
   * the URL or the events, with the endpoint as it would become, so rules written here hold.
   *
   * This is a tenant-wide data-export power: a subscription sends every listed field of every
   * row the event carries in the team, for as long as the endpoint exists, whatever its creator
   * may later lose. Give events whose data some members may not read a permission in
   * config/webhooks.ts (events.<name>.permission): subscribing to them then also needs it.
   */
  create(user: AuthUser | null, draft: EndpointDraft): boolean {
    void user
    void draft
    return false
  }

  /** Change an endpoint, rotate its secret, ping it, retry its deliveries. */
  update(user: AuthUser | null, endpoint: object): boolean {
    void user
    void endpoint
    return false
  }

  /** Delete an endpoint and its delivery log. */
  delete(user: AuthUser | null, endpoint: object): boolean {
    void user
    void endpoint
    return false
  }
}
`

/**
 * The migration's source. With tenancy on, the endpoint, delivery and attempt tables get the
 * tenant column, so the ORM scopes them and PostgreSQL enables row-level security for them
 * (ADR-0007), and their indexes lead with the tenant. `webhook_receipts` is global: a message id
 * belongs to the sender, not to a team.
 *
 * @throws TypeError when `column` is not a lowercase column name
 * @example
 * await fs.write(MIGRATION_PATH, migrationSource(false))
 */
export function migrationSource(tenancy: boolean, column = 'tenant_id'): string {
  if (!COLUMN_NAME.test(column))
    throw new TypeError('The tenant column must be a lowercase column name, such as tenant_id.')
  const tenant = tenancy ? `        t.tenant('${column}')\n` : ''
  const lead = tenancy ? `'${column}', ` : ''
  return `import { migration } from '@strutvane/framework/schema'

// Webhooks (@strutvane/webhooks). Times are epoch milliseconds. { internal: true }: no API resource
// and no admin screen of their own (the package serves its own).
// - webhook_endpoints: uuid is the endpoint's public id (UUIDv7); secret and previous_secret are
//   encrypted with the app key, bound to that uuid (never shown again after creation); an endpoint
//   is enabled while disabled_reason is null. slot (1 to endpoints.maxPerTenant, unique per
//   tenant) makes the endpoint cap hold under concurrent creates. last_ping_at: one ping a minute.
// - webhook_deliveries: one row per message and endpoint (uuid: its public id, UUIDv7); payload
//   is the exact body signed, nulled after payloadRetentionDays.
//   deferred_at is set while a delivery waits for its team's in-flight cap; series_start is the
//   attempt count when the current series began (a manual retry starts a new one).
//   (registered_at, changed_at and queued_at: created_at/updated_at are the framework's own.)
// - webhook_attempts: one row per HTTP attempt (no response body is stored).
// - webhook_receipts: message ids of accepted incoming webhooks (replay protection).
// - webhook_tenants: the tenants that registered an endpoint (prune visits each; retry only those
//   whose next_due_at has come; only ids and times, no data).
// The unique indexes have fixed names: the package recognises a race on each one by its name.
export default migration({
  up(schema) {
    schema.create(
      'webhook_endpoints',
      (t) => {
        t.id()
${tenant}        t.string('uuid', 36)
        t.string('url', 2048)
        t.string('description', 255)
        t.text('events')
        t.text('secret')
        t.text('previous_secret').nullable()
        t.bigInteger('previous_secret_until').nullable()
        t.string('disabled_reason', 32).nullable()
        t.integer('consecutive_failures')
        t.bigInteger('last_success_at').nullable()
        t.bigInteger('last_failure_at').nullable()
        t.bigInteger('registered_at')
        t.bigInteger('changed_at')
        t.bigInteger('last_ping_at').nullable()
        t.integer('slot')
        t.unique([${lead}'uuid'], '${ENDPOINT_UUID_INDEX.name}')
        t.unique([${lead}'slot'], '${ENDPOINT_SLOT_INDEX.name}')
        t.index([${lead}'disabled_reason'])
      },
      { internal: true },
    )
    schema.create(
      'webhook_deliveries',
      (t) => {
        t.id()
${tenant}        t.string('uuid', 36)
        t.bigInteger('endpoint_id')
        t.string('event', 128)
        t.string('message_id', 64)
        t.text('payload').nullable()
        t.string('status', 16)
        t.integer('attempts')
        t.integer('series_start')
        t.bigInteger('next_attempt_at').nullable()
        t.bigInteger('claimed_until').nullable()
        t.bigInteger('deferred_at').nullable()
        t.integer('last_status').nullable()
        t.string('last_error', 32).nullable()
        t.bigInteger('queued_at')
        t.bigInteger('finished_at').nullable()
        t.unique([${lead}'uuid'], '${DELIVERY_UUID_INDEX.name}')
        t.unique([${lead}'endpoint_id', 'message_id'], '${DELIVERY_MESSAGE_INDEX.name}')
        t.index([${lead}'status', 'next_attempt_at'])
        t.index([${lead}'endpoint_id'])
        t.index([${lead}'status', 'claimed_until'])
        t.index([${lead}'endpoint_id', 'id'])
      },
      { internal: true },
    )
    schema.create(
      'webhook_attempts',
      (t) => {
        t.id()
${tenant}        t.bigInteger('delivery_id')
        t.integer('attempt')
        t.bigInteger('started_at')
        t.integer('duration_ms')
        t.integer('status_code').nullable()
        t.string('outcome', 16)
        t.string('error', 32).nullable()
        t.unique([${lead}'delivery_id', 'attempt'], '${ATTEMPT_NUMBER_INDEX.name}')
      },
      { internal: true },
    )
    schema.create(
      'webhook_receipts',
      (t) => {
        t.id()
        t.string('source', 64)
        t.string('message_id', 128)
        t.bigInteger('expires_at')
        t.unique(['source', 'message_id'], '${RECEIPT_INDEX.name}')
        t.index(['expires_at'])
      },
      { internal: true, global: true },
    )
    schema.create(
      'webhook_tenants',
      (t) => {
        t.id()
        t.string('tenant_key', 64)
        t.bigInteger('registered_at')
        t.bigInteger('next_due_at').nullable()
        t.unique(['tenant_key'], '${TENANT_KEY_INDEX.name}')
        t.index(['next_due_at'])
      },
      { internal: true, global: true },
    )
  },
  down(schema) {
    schema.dropIfExists('webhook_tenants')
    schema.dropIfExists('webhook_receipts')
    schema.dropIfExists('webhook_attempts')
    schema.dropIfExists('webhook_deliveries')
    schema.dropIfExists('webhook_endpoints')
  },
})
`
}
