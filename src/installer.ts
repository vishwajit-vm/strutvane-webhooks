/**
 * `@strutvane/webhooks/installer`: what `node strut install:webhooks` does. It writes the config,
 * the endpoint policy (deny by default) and the migration (with the tenant column when tenancy is
 * on), and lists `WebhooksServiceProvider` in `bootstrap/providers.ts` and `webhooks` in
 * `config/index.ts`. Installing again changes nothing (every file is written only when missing);
 * uninstalling keeps the files and the tables (the delivery log is the app's data).
 *
 * Before anything is staged it **refuses** when the app already declares a table with one of the
 * package's fixed names (`install/clash.ts`, RFC-0035 §10), so a refused install changes
 * nothing.
 *
 * @module
 */
import type { DevkitInstallContext, DevkitInstaller } from '@strutvane/framework/devkit'
import { assertNoTableClash } from './install/clash.ts'
import {
  CONFIG_PATH,
  CONFIG_SOURCE,
  MIGRATION_PATH,
  migrationSource,
  POLICY_PATH,
  POLICY_SOURCE,
} from './install/stubs.ts'

const PROVIDER = { specifier: '@strutvane/webhooks/provider', name: 'WebhooksServiceProvider' }
const CONFIG = { specifier: './webhooks.ts', name: 'webhooks' }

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
    await writeOnce(ctx, CONFIG_PATH, CONFIG_SOURCE)
    await writeOnce(ctx, POLICY_PATH, POLICY_SOURCE)
    if (!(await ctx.fs.exists(MIGRATION_PATH))) {
      const { tenancy, column } = await tenancyOf(ctx)
      await ctx.fs.write(MIGRATION_PATH, migrationSource(tenancy, column))
      if (tenancy)
        ctx.log.info(
          'Tenancy is on: the webhook tables get a tenant column (and row-level security on PostgreSQL); webhooks:retry and webhooks:prune visit every tenant with endpoints.',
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
 * Tenancy from the `--tenancy` / `--no-tenancy` answer, else from `config/tenancy.ts`
 * (`enabled: true`, comments ignored), and its tenant column.
 */
async function tenancyOf(
  ctx: DevkitInstallContext,
): Promise<{ readonly tenancy: boolean; readonly column: string }> {
  const exists = await ctx.fs.exists('config/tenancy.ts')
  // Comments first: the skeleton's own comment mentions enabled: true in prose.
  const code = exists
    ? (await ctx.fs.read('config/tenancy.ts'))
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:'"])\/\/.*$/gm, '$1')
    : ''
  const column = /\bcolumn\s*:\s*['"]([a-z][a-z0-9_]{0,62})['"]/.exec(code)?.[1] ?? 'tenant_id'
  const answer = ctx.answers['tenancy']
  const tenancy = typeof answer === 'boolean' ? answer : /\benabled\s*:\s*true\b/.test(code)
  return { tenancy, column }
}

export {
  type TableClash,
  WEBHOOK_TABLES,
  WebhooksInstallError,
  type WebhooksInstallErrorCode,
} from './install/clash.ts'
