/**
 * The console commands: `webhooks:retry` (scheduled every minute), `webhooks:prune` (daily) and
 * `webhooks:reseal` (by hand, a step of an `APP_KEY` rotation).
 *
 * In a tenancy app the webhook tables are per tenant. The framework can't list tenants yet
 * (RFC-0035 §11 gap 4), so the package keeps its own list (`webhook_tenants`: every tenant that
 * registered an endpoint), and the commands visit listed tenants in turn, inside each (so
 * row-level security applies). Every `tenant_key` is checked to be a UUID before
 * `runWithTenant` (ADR-0007 rule 5). `--tenant=<uuid>` (repeatable) limits a run to the named
 * tenants. Two ways of visiting (RFC-0035 §10):
 *
 * - **`webhooks:retry` is an availability sweep** (a stated deviation from RFC-0029 §8.3): without
 *   `--tenant` it visits only the tenants whose `next_due_at` has come (the sweep resets it to
 *   the tenant's next due time, or clears it). One tenant's failure is logged and the others
 *   still run, so one tenant can't hold up everyone's deliveries; the command then fails
 *   (`webhooks_runs_failed`). Each run starts at a different tenant (rotating by the minute) and
 *   stops visiting after {@link RETRY_BUDGET_MS}; after {@link MAX_CONSECUTIVE_FAILURES} failed
 *   tenants in a row (the database is probably down) it stops with one summary line.
 * - **`webhooks:prune` and `webhooks:reseal` are maintenance runs** (RFC-0029 §8.3): every listed
 *   tenant in a stable order. A failure, or a malformed `tenant_key`, stops the command, which
 *   prints the last finished tenant; `--resume-after=<uuid>` goes on after it. Each step is
 *   idempotent, so running again is always safe.
 *
 * Human output goes only through the command's own output (`ctx.out`); the app log gets the
 * per-tenant errors (name and code only).
 *
 * @module
 */
import type { AnyCommand, Output } from '@strutvane/framework/console'
import { defineCommand } from '@strutvane/framework/console'
import type { Logger } from '@strutvane/framework/contracts'
import { runWithTenant } from '@strutvane/framework/database'
import { errorFields, WebhooksError } from './errors.ts'
import type { ReceiptStore } from './incoming/receipts.ts'
import { isTenantId } from './names.ts'
import type { WebhookService } from './service.ts'

/** How long one `webhooks:retry` run keeps visiting tenants (it runs every minute). */
export const RETRY_BUDGET_MS = 45_000

/** Failed tenants in a row after which a `webhooks:retry` run gives up. */
export const MAX_CONSECUTIVE_FAILURES = 3

/** Run work inside the app (its scope, so the ORM uses its connection). */
export type Runner = <T>(work: () => Promise<T>) => Promise<T>

const TENANT_FLAG = {
  tenant: {
    type: 'string',
    multiple: true,
    description: 'Work inside this tenant only (repeatable); default: every tenant with endpoints',
  },
} as const

const MAINTENANCE_FLAGS = {
  ...TENANT_FLAG,
  'resume-after': {
    type: 'string',
    description:
      'Go on after this tenant (the last finished one a stopped run printed), in list order',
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
        'Sends deliveries whose retry is due, and takes over deliveries whose worker stopped mid-attempt. Needed with the sync queue connection (it ignores delays); a safety net otherwise. Visits only the tenants with deliveries due. Scheduled every minute.',
      flags: TENANT_FLAG,
      examples: ['node strut webhooks:retry', 'node strut webhooks:retry --tenant=<uuid>'],
      async run(ctx) {
        const totals = { attempted: 0, succeeded: 0, queued: 0 }
        const deadline = now() + RETRY_BUDGET_MS
        const failed = await sweepTenants(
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
        if (failed > 0)
          throw new WebhooksError('webhooks_runs_failed', {
            message: `${failed} tenant(s) failed; the app log (module webhooks) names each.`,
          })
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
        'Deletes expired replay receipts of incoming webhooks, then finished deliveries (and their attempts) older than retentionDays in config/webhooks.ts and the payloads of those older than payloadRetentionDays, tenant by tenant. A failure stops the run and prints the last finished tenant: run again with --resume-after=<that tenant>. Scheduled daily.',
      flags: MAINTENANCE_FLAGS,
      examples: [
        'node strut webhooks:prune',
        'node strut webhooks:prune --tenant=<uuid>',
        'node strut webhooks:prune --resume-after=<uuid>',
      ],
      async run(ctx) {
        // Receipts first: they are global, so a failing tenant never keeps them from expiring.
        const store = receipts()
        const expired = store === undefined ? 0 : await run(() => store.prune(now()))
        let deliveries = 0
        let payloads = 0
        await maintenanceRun(
          ctx.flags.tenant,
          ctx.flags['resume-after'],
          options,
          ctx.out,
          async () => {
            const pruned = await service().prune()
            deliveries += pruned.deliveries
            payloads += pruned.payloads
          },
        )
        ctx.out.success(
          `Deleted ${deliveries} old delivery(ies), dropped ${payloads} old payload(s) and deleted ${expired} expired receipt(s).`,
        )
        return { data: { deliveries, payloads, receipts: expired } }
      },
    }),
    defineCommand({
      name: 'webhooks:reseal',
      description: 'Seal every endpoint secret again with the current APP_KEY',
      details:
        'A step of an APP_KEY rotation: while the old key is still listed in APP_PREVIOUS_KEYS, re-encrypts every endpoint secret (and every previous secret still in its overlap) with the current key, tenant by tenant. Idempotent. Secrets no key opens are left as they are and counted: rotate those endpoints. A failure stops the run and prints the last finished tenant: run again with --resume-after=<that tenant>.',
      flags: MAINTENANCE_FLAGS,
      examples: ['node strut webhooks:reseal', 'node strut webhooks:reseal --resume-after=<uuid>'],
      async run(ctx) {
        const totals = { endpoints: 0, resealed: 0, unreadable: 0, changed: 0 }
        await maintenanceRun(
          ctx.flags.tenant,
          ctx.flags['resume-after'],
          options,
          ctx.out,
          async () => {
            const done = await service().reseal()
            totals.endpoints += done.endpoints
            totals.resealed += done.resealed
            totals.unreadable += done.unreadable
            totals.changed += done.changed
          },
        )
        if (totals.unreadable > 0)
          ctx.out.warn(
            `${totals.unreadable} endpoint(s) have a secret no key opens; the app log names each by uuid. Rotate their secrets.`,
          )
        ctx.out.success(
          `Re-sealed the secrets of ${totals.resealed} of ${totals.endpoints} endpoint(s) with the current key.`,
        )
        return { data: totals }
      },
    }),
  ]
}

/**
 * The availability sweep (`webhooks:retry`): run `work` once (no tenancy), inside each named
 * tenant, or inside each tenant whose deliveries are due. One failure is logged and the rest
 * still run; the number of failed tenants is returned. A single named tenant's error is thrown.
 */
async function sweepTenants(
  flag: unknown,
  options: CommandOptions,
  work: () => Promise<void>,
  deadline: number,
): Promise<number> {
  const named = tenantList(flag)
  return options.run(async () => {
    if (!options.tenancy && named.length === 0) {
      await work()
      return 0
    }
    const listed = named.length > 0 ? named : await options.service().dueTenants()
    const logger = options.logger()
    // Rotate the starting tenant by the minute, so no tenant is always visited last.
    const start = listed.length === 0 ? 0 : Math.floor(options.now() / 60_000) % listed.length
    const order = [...listed.slice(start), ...listed.slice(0, start)]
    let failed = 0
    let inARow = 0
    for (const [index, tenant] of order.entries()) {
      if (options.now() >= deadline) {
        logger.warn('webhooks: the run stopped at its time budget; the next run goes on', {
          visited: index,
          tenants: order.length,
        })
        break
      }
      try {
        // Only well-formed ids reach runWithTenant (the list is the package's own table).
        if (!isTenantId(tenant)) throw malformedEntry()
        await runWithTenant(tenant.toLowerCase(), work)
        inARow = 0
      } catch (error) {
        if (named.length > 0 && listed.length === 1) throw error
        failed += 1
        inARow += 1
        logger.error('webhooks: a tenant run failed', {
          ...(isTenantId(tenant) ? { tenant } : {}),
          ...errorFields(error),
        })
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

/**
 * A maintenance run (RFC-0029 §8.3; `webhooks:prune`, `webhooks:reseal`): run `work` once (no
 * tenancy), or inside each named or listed tenant in list order, after `resumeAfter` when given.
 * The first failure, or a malformed entry, stops the run: the last finished tenant is printed
 * (for `--resume-after`) and the command fails with `webhooks_runs_failed`.
 */
async function maintenanceRun(
  flag: unknown,
  resumeFlag: unknown,
  options: CommandOptions,
  out: Output,
  work: () => Promise<void>,
): Promise<void> {
  const named = tenantList(flag)
  const resumeAfter = resumeTenant(resumeFlag)
  await options.run(async () => {
    if (!options.tenancy && named.length === 0) {
      if (resumeAfter !== undefined) throw usage('--resume-after needs tenancy')
      await work()
      return
    }
    const listed = named.length > 0 ? named : await options.service().knownTenants()
    let order = listed
    if (resumeAfter !== undefined) {
      const at = listed.findIndex((tenant) => tenant.toLowerCase() === resumeAfter)
      if (at === -1)
        throw usage('--resume-after must name a tenant of this run (the last finished one printed)')
      order = listed.slice(at + 1)
    }
    let last: string | undefined
    for (const tenant of order) {
      try {
        if (!isTenantId(tenant)) throw malformedEntry()
        await runWithTenant(tenant.toLowerCase(), work)
      } catch (error) {
        options.logger().error('webhooks: a tenant run failed; the run stopped', {
          ...(isTenantId(tenant) ? { tenant } : {}),
          ...errorFields(error),
        })
        if (named.length === 1) throw error
        const resume =
          last === undefined
            ? 'No tenant finished; run the command again.'
            : `Last finished tenant: ${last}. Go on with --resume-after=${last}.`
        out.warn(`The run stopped at a failing tenant. ${resume}`)
        throw new WebhooksError('webhooks_runs_failed', {
          message: `The run stopped at a failing tenant (the app log, module webhooks, has the error). ${resume}`,
        })
      }
      last = tenant.toLowerCase()
    }
  })
}

/** A `webhook_tenants` entry that is not a UUID (never passed to `runWithTenant`). */
function malformedEntry(): WebhooksError {
  return new WebhooksError('webhooks_invalid_config', {
    message: 'An entry of webhook_tenants is not a tenant id (a UUID).',
    hint: 'Delete the entry from webhook_tenants (it was not written by this package).',
  })
}

function tenantList(value: unknown): string[] {
  const list = value === undefined ? [] : Array.isArray(value) ? value : [value]
  for (const tenant of list)
    if (!isTenantId(tenant)) throw usage('--tenant must be a tenant id (a UUID)')
  return (list as string[]).map((tenant) => tenant.toLowerCase())
}

function resumeTenant(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (!isTenantId(value)) throw usage('--resume-after must be a tenant id (a UUID)')
  return value.toLowerCase()
}

function usage(message: string): WebhooksError {
  return new WebhooksError('webhooks_invalid_config', { message, hint: message })
}
