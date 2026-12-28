/**
 * The console commands: `webhooks:retry` (scheduled every minute) and `webhooks:prune` (daily).
 *
 * In a tenancy app the webhook tables are per tenant, and 0.5 can't list tenants (RFC-0035 §11
 * gap 4), so both take `--tenant=<uuid>` (repeatable) and the app schedules them per tenant; the
 * provider's boot warns with how. Without `--tenant` in a tenancy app they fail with that fix.
 *
 * @module
 */
import type { AnyCommand } from '@strutvane/framework/console'
import { defineCommand } from '@strutvane/framework/console'
import { runWithTenant } from '@strutvane/framework/database'
import { WebhooksError } from './errors.ts'
import type { ReceiptStore } from './incoming/receipts.ts'
import type { WebhookService } from './service.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Run work inside the app (its scope, so the ORM uses its connection). */
export type Runner = <T>(work: () => Promise<T>) => Promise<T>

const TENANT_FLAG = {
  tenant: {
    type: 'string',
    multiple: true,
    description: 'Work inside this tenant (repeatable); needed when tenancy is on',
  },
} as const

/** What the commands are built from. */
export interface CommandOptions {
  readonly service: () => WebhookService
  readonly receipts: () => ReceiptStore | undefined
  readonly run: Runner
  readonly now: () => number
  readonly tenancy: boolean
}

/**
 * The commands (see the module docs).
 *
 * @example
 * for (const command of webhookCommands(options)) app.addCommand(command)
 */
export function webhookCommands(options: CommandOptions): readonly AnyCommand[] {
  const { service, receipts, run, now, tenancy } = options
  return [
    defineCommand({
      name: 'webhooks:retry',
      description: 'Send the webhook deliveries that are due',
      details:
        'Sends deliveries whose retry is due, and takes over deliveries whose worker stopped mid-attempt. Needed with the sync queue connection (it ignores delays); a safety net otherwise. Scheduled every minute.',
      flags: TENANT_FLAG,
      examples: ['node strut webhooks:retry', 'node strut webhooks:retry --tenant=<uuid>'],
      async run(ctx) {
        const totals = { attempted: 0, succeeded: 0 }
        await perTenant(ctx.flags.tenant, run, async () => {
          const done = await service().sweep()
          totals.attempted += done.attempted
          totals.succeeded += done.succeeded
        })
        ctx.out.success(
          `Attempted ${totals.attempted} delivery(ies); ${totals.succeeded} succeeded.`,
        )
        return { data: totals }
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
        // In a tenancy app without --tenant only the (global) receipts are pruned: that is what the
        // provider schedules there, so the daily run doesn't fail.
        if (!tenancy || tenantList(ctx.flags.tenant).length > 0)
          await perTenant(ctx.flags.tenant, run, async () => {
            deliveries += await service().prune()
          })
        else ctx.out.info('Tenancy is on: deliveries are pruned per tenant with --tenant=<uuid>.')
        const store = receipts()
        const expired = store === undefined ? 0 : await run(() => store.prune(now()))
        ctx.out.success(
          `Deleted ${deliveries} old delivery(ies) and ${expired} expired receipt(s).`,
        )
        return { data: { deliveries, receipts: expired } }
      },
    }),
  ]
}

async function perTenant(flag: unknown, run: Runner, work: () => Promise<void>): Promise<void> {
  const tenants = tenantList(flag)
  await run(async () => {
    if (tenants.length === 0) {
      try {
        await work()
      } catch (error) {
        if (error instanceof WebhooksError && error.code === 'webhooks_tenant_required')
          throw usage(
            'the webhook tables are kept per tenant: name the tenants with --tenant=<uuid> (repeatable)',
          )
        throw error
      }
      return
    }
    for (const tenant of tenants) await runWithTenant(tenant, work)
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
