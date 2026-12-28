/**
 * The console commands: `webhooks:retry` (scheduled every minute) and `webhooks:prune` (daily).
 *
 * In a tenancy app the webhook tables are per tenant. The framework can't list tenants yet
 * (RFC-0035 §11 gap 4), so the package keeps its own list (`webhook_tenants`: every tenant that
 * registered an endpoint) and, without `--tenant`, both commands visit each listed tenant in
 * turn (inside that tenant, so row-level security applies). `--tenant=<uuid>` (repeatable) limits
 * them to the named tenants. One tenant's failure is logged and the others still run; the command
 * then fails (`webhooks_runs_failed`), so the scheduler's monitoring sees it. Each run starts at
 * a different tenant (rotating by the minute) and `webhooks:retry` stops visiting after
 * {@link RETRY_BUDGET_MS}, so no tenant is always last and a run ends before the next one is due.
 * After {@link MAX_CONSECUTIVE_FAILURES} failed tenants in a row (the database is probably down)
 * the run stops with one summary line instead of an error per tenant.
 *
 * @module
 */
import type { AnyCommand } from '@strutvane/framework/console'
import { defineCommand } from '@strutvane/framework/console'
import type { Logger } from '@strutvane/framework/contracts'
import { runWithTenant } from '@strutvane/framework/database'
import { errorFields, WebhooksError } from './errors.ts'
import type { ReceiptStore } from './incoming/receipts.ts'
import type { WebhookService } from './service.ts'

/** How long one `webhooks:retry` run keeps visiting tenants (it runs every minute). */
export const RETRY_BUDGET_MS = 45_000

/** Failed tenants in a row after which a run gives up. */
export const MAX_CONSECUTIVE_FAILURES = 3

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Run work inside the app (its scope, so the ORM uses its connection). */
export type Runner = <T>(work: () => Promise<T>) => Promise<T>

const TENANT_FLAG = {
  tenant: {
    type: 'string',
    multiple: true,
    description: 'Work inside this tenant only (repeatable); default: every tenant with endpoints',
  },
} as const

/** What the commands are built from. */
export interface CommandOptions {
  readonly service: () => WebhookService
  readonly receipts: () => ReceiptStore | undefined
  readonly run: Runner
  readonly now: () => number
  readonly tenancy: boolean
  readonly logger: () => Logger
}

/**
 * The commands (see the module docs).
 *
 * @example
 * for (const command of webhookCommands(options)) app.addCommand(command)
 */
export function webhookCommands(options: CommandOptions): readonly AnyCommand[] {
  const { service, receipts, run, now } = options
  return [
    defineCommand({
      name: 'webhooks:retry',
      description: 'Send the webhook deliveries that are due',
      details:
        'Sends deliveries whose retry is due, and takes over deliveries whose worker stopped mid-attempt. Needed with the sync queue connection (it ignores delays); a safety net otherwise. Scheduled every minute.',
      flags: TENANT_FLAG,
      examples: ['node strut webhooks:retry', 'node strut webhooks:retry --tenant=<uuid>'],
      async run(ctx) {
        const totals = { attempted: 0, succeeded: 0, queued: 0 }
        const deadline = now() + RETRY_BUDGET_MS
        const failed = await perTenant(
          ctx.flags.tenant,
          options,
          async () => {
            const done = await service().sweep(undefined, deadline)
            totals.attempted += done.attempted
            totals.succeeded += done.succeeded
            totals.queued += done.queued ?? 0
          },
          deadline,
        )
        ctx.out.success(
          `Attempted ${totals.attempted} delivery(ies); ${totals.succeeded} succeeded; ${totals.queued} queued.`,
        )
        failIfAny(failed)
        return {
          data:
            totals.queued > 0
              ? totals
              : { attempted: totals.attempted, succeeded: totals.succeeded },
        }
      },
    }),
    defineCommand({
      name: 'webhooks:prune',
      description: 'Delete old webhook deliveries and expired receipts',
      details:
        'Deletes finished deliveries (and their attempts) older than retentionDays in config/webhooks.ts, and expired replay receipts of incoming webhooks. Scheduled daily.',
      flags: TENANT_FLAG,
      examples: ['node strut webhooks:prune', 'node strut webhooks:prune --tenant=<uuid>'],
      async run(ctx) {
        let deliveries = 0
        const failed = await perTenant(ctx.flags.tenant, options, async () => {
          deliveries += await service().prune()
        })
        const store = receipts()
        const expired = store === undefined ? 0 : await run(() => store.prune(now()))
        ctx.out.success(
          `Deleted ${deliveries} old delivery(ies) and ${expired} expired receipt(s).`,
        )
        failIfAny(failed)
        return { data: { deliveries, receipts: expired } }
      },
    }),
  ]
}

/**
 * Run `work` once (no tenancy), inside each named tenant, or inside each tenant on the package's
 * list. With several tenants, one failure is logged and the rest still run; the number of failed
 * tenants is returned. A single run's error is thrown.
 */
async function perTenant(
  flag: unknown,
  options: CommandOptions,
  work: () => Promise<void>,
  deadline?: number,
): Promise<number> {
  const named = tenantList(flag)
  return options.run(async () => {
    if (!options.tenancy && named.length === 0) {
      await work()
      return 0
    }
    const listed = named.length > 0 ? named : await options.service().knownTenants()
    const logger = options.logger()
    // Rotate the starting tenant by the minute, so no tenant is always visited last.
    const start = listed.length === 0 ? 0 : Math.floor(options.now() / 60_000) % listed.length
    const order = [...listed.slice(start), ...listed.slice(0, start)]
    let failed = 0
    let inARow = 0
    for (const [index, tenant] of order.entries()) {
      if (deadline !== undefined && options.now() >= deadline) {
        logger.warn('webhooks: the run stopped at its time budget; the next run goes on', {
          visited: index,
          tenants: order.length,
        })
        break
      }
      // Only well-formed ids reach runWithTenant (the list is the package's own table).
      if (!UUID.test(tenant)) {
        logger.debug('webhooks: skipped a malformed entry in webhook_tenants')
        continue
      }
      try {
        await runWithTenant(tenant.toLowerCase(), work)
        inARow = 0
      } catch (error) {
        if (named.length > 0 && listed.length === 1) throw error
        failed += 1
        inARow += 1
        logger.error('webhooks: a tenant run failed', { tenant, ...errorFields(error) })
        if (inARow >= MAX_CONSECUTIVE_FAILURES) {
          logger.error('webhooks: the run stopped after repeated failures', {
            failed,
            tenants: order.length,
          })
          break
        }
      }
    }
    return failed
  })
}

/** Fail the command when any tenant failed (the log has each one). */
function failIfAny(failed: number): void {
  if (failed > 0)
    throw new WebhooksError('webhooks_runs_failed', {
      message: `${failed} tenant(s) failed; the app log (module webhooks) names each.`,
    })
}

function tenantList(value: unknown): string[] {
  const list = value === undefined ? [] : Array.isArray(value) ? value : [value]
  for (const tenant of list)
    if (typeof tenant !== 'string' || !UUID.test(tenant))
      throw usage('--tenant must be a tenant id (a UUID)')
  return (list as string[]).map((tenant) => tenant.toLowerCase())
}

function usage(message: string): WebhooksError {
  return new WebhooksError('webhooks_invalid_config', { message, hint: message })
}
