/**
 * `@strutvane/webhooks/installer`: what `node strut install:webhooks` does. It writes the config,
 * the endpoint policy (deny by default) and the migration (with the tenant column when tenancy is
 * on), and lists `WebhooksServiceProvider` in `bootstrap/providers.ts` and `webhooks` in
 * `config/index.ts`. Installing again changes nothing (every file is written only when missing);
 * uninstalling keeps the files and the tables (the delivery log is the app's data).
 *
 * Before anything is staged it **refuses** (so a refused install changes nothing) when:
 * - the app already declares a table with one of the package's fixed names (`install/clash.ts`,
 *   RFC-0035 §10);
 * - `config/tenancy.ts` sets `enabled` or `column` in a way text can't read, and no `--tenancy` /
 *   `--no-tenancy` answer settles it (`install/tenancy.ts`; quoted and bare keys both count, so the
 *   create-strutvane JSON shape `"enabled": true` is read as on: acceptance A-16);
 * - the migration already exists but doesn't match the app's tenancy (written without the tenant
 *   column in a teams app, or with another column): the message gives the exact fix, for a
 *   migration that has run and one that hasn't (acceptance A-15).
 *
 * @module
 */
import type { DevkitInstallContext, DevkitInstaller } from '@strutvane/framework/devkit'
import { assertNoTableClash, WebhooksInstallError } from './install/clash.ts'
import {
  CONFIG_PATH,
  CONFIG_SOURCE,
  MIGRATION_PATH,
  migrationSource,
  POLICY_PATH,
  POLICY_SOURCE,
} from './install/stubs.ts'
import {
  decideTenancy,
  migrationMismatch,
  mismatchFix,
  TENANCY_CONFIG_PATH,
  type TenancyDecision,
  tenancyFromText,
  unreadableFix,
} from './install/tenancy.ts'

const PROVIDER = { specifier: '@strutvane/webhooks/provider', name: 'WebhooksServiceProvider' }
const CONFIG = { specifier: './webhooks.ts', name: 'webhooks' }
/** The command that runs this installer (named in the fixes it prints). */
const COMMAND = 'install:webhooks'

/**
 * The installer (see the module docs).
 *
 * @example
 * await installer.install(ctx)
 */
export const installer: DevkitInstaller = {
  name: '@strutvane/webhooks',
  description: 'Webhooks: config, endpoint policy, webhook tables migration and provider',
  async install(ctx: DevkitInstallContext): Promise<void> {
    // First, before anything is staged: the package's table names must be free.
    await assertNoTableClash(ctx.projectRoot, [MIGRATION_PATH])
    // Tenancy decides the migration: decided (or refused) before anything is staged.
    const decision = await tenancyOf(ctx)
    await writeOnce(ctx, CONFIG_PATH, CONFIG_SOURCE)
    await writeOnce(ctx, POLICY_PATH, POLICY_SOURCE)
    if (await ctx.fs.exists(MIGRATION_PATH)) {
      // Installing again keeps the file, but never a migration that contradicts the app's tenancy
      // (A-15): that would leave tables without the tenant column and every request at 503.
      const mismatch = migrationMismatch(await ctx.fs.read(MIGRATION_PATH), decision)
      if (mismatch !== undefined)
        throw new WebhooksInstallError('webhooks.install.tenancy_mismatch', {
          detail: mismatchFix({ path: MIGRATION_PATH, command: COMMAND, decision, ...mismatch }),
        })
    } else {
      await ctx.fs.write(MIGRATION_PATH, migrationSource(decision.tenancy, decision.column))
      ctx.log.info(
        decision.tenancy
          ? `Tenancy is on: the webhook tables get the tenant column ${decision.column} (and row-level security on PostgreSQL); webhooks:retry and webhooks:prune visit every tenant with endpoints.`
          : 'Tenancy is off: the webhook tables are global. If the app has teams, run install:webhooks --tenancy before migrating.',
      )
    }
    await ctx.app.addProvider(PROVIDER)
    await ctx.app.addConfig(CONFIG)
    ctx.log.info('Run `node strut migrate` to create the webhook tables.')
    ctx.log.info(
      'List the events teams may subscribe to in config/webhooks.ts, and decide who manages endpoints in app/policies/webhook-endpoint.policy.ts.',
    )
    ctx.log.info(
      'Run a queue worker (node strut queue:work) and the scheduler (webhooks:retry runs every minute).',
    )
  },
  async uninstall(ctx: DevkitInstallContext): Promise<void> {
    await ctx.app.removeProvider(PROVIDER)
    await ctx.app.removeConfig(CONFIG)
    ctx.log.info(
      `Kept ${CONFIG_PATH}, ${POLICY_PATH}, the migration and the webhook tables. Remove them yourself if you no longer need them.`,
    )
  },
}

export default installer

async function writeOnce(ctx: DevkitInstallContext, path: string, source: string): Promise<void> {
  if (await ctx.fs.exists(path)) ctx.log.info(`${path} exists; kept as it is.`)
  else await ctx.fs.write(path, source)
}

/**
 * Tenancy from the `--tenancy` / `--no-tenancy` answer, else from `config/tenancy.ts` read as text
 * (quoted or bare keys, comments ignored: install/tenancy.ts). Refuses when neither can say.
 */
async function tenancyOf(ctx: DevkitInstallContext): Promise<TenancyDecision> {
  const source = (await ctx.fs.exists(TENANCY_CONFIG_PATH))
    ? await ctx.fs.read(TENANCY_CONFIG_PATH)
    : undefined
  const decision = decideTenancy(ctx.answers['tenancy'], tenancyFromText(source))
  if ('unreadable' in decision)
    throw new WebhooksInstallError('webhooks.install.tenancy_unreadable', {
      detail: unreadableFix(decision, COMMAND),
    })
  return decision
}

export {
  type TableClash,
  WEBHOOK_TABLES,
  WebhooksInstallError,
  type WebhooksInstallErrorCode,
} from './install/clash.ts'
