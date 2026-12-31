/**
 * The installer through the framework's real installer kit on a skeleton-shaped app: what it
 * writes, tenancy detection, idempotence, a clean uninstall, and that the written files work (the
 * migration replays, the config resolves, the policy denies).
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { replayInSandbox } from '@strutvane/framework/database'
import { checkIdempotent, runInstaller } from '@strutvane/framework/devkit'
import { describe, expect, it } from 'vitest'
import { findTableClashes, webhookTablesIn } from '../src/install/clash.ts'
import {
  CONFIG_PATH,
  CONFIG_SOURCE,
  MIGRATION_FILE_NAME,
  MIGRATION_PATH,
  migrationSource,
  POLICY_PATH,
  POLICY_SOURCE,
} from '../src/install/stubs.ts'
import installerDefault, {
  installer,
  WEBHOOK_TABLES,
  WebhooksInstallError,
} from '../src/installer.ts'
import { resolveSettings } from '../src/settings.ts'
import { tempDir } from './helpers/app.ts'

const PROVIDERS = `// The service providers that run at boot.
import type { AnyProvider } from '@strutvane/framework'
import { AppServiceProvider } from '../app/providers/app.provider.ts'

const providers: readonly AnyProvider[] = [AppServiceProvider]

export default providers
`

const CONFIG_INDEX = `import type { ConfigFiles } from '@strutvane/framework'
import app from './app.ts'

export default { app } satisfies ConfigFiles
`

const TENANCY = (
  enabled: boolean,
  column = 'tenant_id',
): string => `// Teams are off. The installer writes \`enabled: true\` when you answer yes to teams.
/* enabled: true in a block comment too */
export default {
  enabled: ${enabled},
  column: '${column}',
}
`

const TENANT_TABLES = ['webhook_endpoints', 'webhook_deliveries', 'webhook_attempts']

function skeleton(tenancy?: boolean, column?: string): string {
  const root = tempDir('webhooks-install-')
  for (const dir of [
    'bootstrap',
    'config',
    join('database', 'migrations'),
    join('app', 'policies'),
  ])
    mkdirSync(join(root, dir), { recursive: true })
  writeFileSync(join(root, 'bootstrap', 'providers.ts'), PROVIDERS)
  writeFileSync(join(root, 'config', 'index.ts'), CONFIG_INDEX)
  if (tenancy !== undefined)
    writeFileSync(join(root, 'config', 'tenancy.ts'), TENANCY(tenancy, column))
  writeFileSync(join(root, '.env'), 'APP_NAME=Shop\n')
  writeFileSync(join(root, '.env.example'), 'APP_NAME=\n')
  writeFileSync(join(root, 'package.json'), '{ "name": "shop", "private": true }\n')
  return root
}

const read = (root: string, path: string): string => readFileSync(join(root, path), 'utf8')

/** The installer's own error under the devkit's wrapper (`DevkitError` with the cause). */
async function refusal(run: Promise<unknown>): Promise<WebhooksInstallError> {
  try {
    await run
  } catch (error) {
    const cause = (error as { readonly cause?: unknown }).cause
    if (cause instanceof WebhooksInstallError) return cause
    throw error
  }
  throw new Error('the install was not refused')
}

describe('installer', () => {
  it('writes config, policy and migration, and lists the provider and config', async () => {
    const root = skeleton()
    const result = await runInstaller(installer, { projectRoot: root })
    expect(result.committed).toBe(true)
    expect(read(root, CONFIG_PATH)).toBe(CONFIG_SOURCE)
    expect(read(root, POLICY_PATH)).toBe(POLICY_SOURCE)
    for (const table of [...TENANT_TABLES, 'webhook_receipts'])
      expect(read(root, MIGRATION_PATH)).toContain(`'${table}'`)
    expect(read(root, MIGRATION_PATH)).not.toContain('t.tenant(')
    const providers = read(root, 'bootstrap/providers.ts')
    expect(providers).toContain(
      "import { WebhooksServiceProvider } from '@strutvane/webhooks/provider'",
    )
    expect(providers).toMatch(/\[AppServiceProvider, WebhooksServiceProvider\]/)
    expect(read(root, 'config/index.ts')).toContain("import webhooks from './webhooks.ts'")
    // No env keys: secrets of incoming sources are the app's own.
    expect(read(root, '.env')).toBe('APP_NAME=Shop\n')
    expect(installerDefault).toBe(installer)
  })

  it('detects tenancy from config/tenancy.ts, ignoring comments; an answer wins', async () => {
    const on = skeleton(true)
    await runInstaller(installer, { projectRoot: on })
    expect(read(on, MIGRATION_PATH)).toContain("t.tenant('tenant_id')")
    const off = skeleton(false)
    await runInstaller(installer, { projectRoot: off })
    expect(read(off, MIGRATION_PATH)).not.toContain('t.tenant(')
    const forced = skeleton(false)
    await runInstaller(installer, { projectRoot: forced, answers: { tenancy: true } })
    expect(read(forced, MIGRATION_PATH)).toContain("t.tenant('tenant_id')")
    const refused = skeleton(true)
    await runInstaller(installer, { projectRoot: refused, answers: { tenancy: false } })
    expect(read(refused, MIGRATION_PATH)).not.toContain('t.tenant(')
  })

  describe('teams apps made by create-strutvane (acceptance A-15, A-16)', () => {
    /** What create-strutvane 0.5.7 writes for `--teams`: JSON, quoted keys. */
    const INSTALLER_TENANCY = `// Teams: each customer company sees only its own data.
// "resolver": how a request picks its team (the in-app team switcher, or the subdomain).
export default {
  "enabled": true,
  "column": "tenant_id",
  "resolver": "session"
}
`
    function teamsApp(): string {
      const root = skeleton()
      writeFileSync(join(root, 'config', 'tenancy.ts'), INSTALLER_TENANCY)
      return root
    }

    it('reads the quoted "enabled": true and writes the tenant column, saying so', async () => {
      const root = teamsApp()
      const result = await runInstaller(installer, { projectRoot: root })
      expect(read(root, MIGRATION_PATH)).toContain("t.tenant('tenant_id')")
      expect(result.messages.map((m) => m.message).join('\n')).toContain(
        'Tenancy is on: the webhook tables get the tenant column tenant_id',
      )
    })

    it('says when tenancy is off, and how to turn it on', async () => {
      const result = await runInstaller(installer, { projectRoot: skeleton(false) })
      expect(result.messages.map((m) => m.message).join('\n')).toContain(
        'Tenancy is off: the webhook tables are global. If the app has teams, run install:webhooks --tenancy',
      )
    })

    it.each([
      ['installing again', {}],
      ['installing again with --tenancy', { tenancy: true }],
    ])(
      '%s over a global migration refuses with the fix and changes nothing',
      async (_n, answers) => {
        const root = teamsApp()
        const wrong = migrationSource(false)
        writeFileSync(join(root, MIGRATION_PATH), wrong)
        const error = await refusal(runInstaller(installer, { projectRoot: root, answers }))
        expect(error.code).toBe('webhooks.install.tenancy_mismatch')
        expect(error.message).toContain(`${MIGRATION_PATH} was written without a tenant column`)
        expect(error.message).toContain('tenancy is on with the tenant column tenant_id')
        expect(error.message).toContain(`delete ${MIGRATION_PATH}`)
        expect(error.message).toContain('node strut install:webhooks --tenancy')
        expect(error.message).toContain('node strut migrate:rollback')
        expect(read(root, MIGRATION_PATH)).toBe(wrong)
        expect(existsSync(join(root, CONFIG_PATH))).toBe(false)
        expect(read(root, 'bootstrap/providers.ts')).toBe(PROVIDERS)
        // The fix it gives works: without the file, --tenancy writes the tenant tables.
        rmSync(join(root, MIGRATION_PATH))
        await runInstaller(installer, { projectRoot: root, answers: { tenancy: true } })
        expect(read(root, MIGRATION_PATH)).toContain("t.tenant('tenant_id')")
      },
    )

    it('refuses a tenant migration in an app without tenancy, or with another column', async () => {
      const off = skeleton(false)
      writeFileSync(join(off, MIGRATION_PATH), migrationSource(true))
      const error = await refusal(runInstaller(installer, { projectRoot: off }))
      expect(error.code).toBe('webhooks.install.tenancy_mismatch')
      expect(error.message).toContain('with the tenant column tenant_id, but tenancy is off')
      expect(error.message).toContain('--no-tenancy')
      const other = skeleton(true, 'team_id')
      writeFileSync(join(other, MIGRATION_PATH), migrationSource(true, 'tenant_id'))
      const column = await refusal(runInstaller(installer, { projectRoot: other }))
      expect(column.message).toContain('tenancy is on with the tenant column team_id')
    })

    it('installing again over a matching migration still changes nothing', async () => {
      const root = teamsApp()
      await runInstaller(installer, { projectRoot: root })
      const first = read(root, MIGRATION_PATH)
      // Not refused (it resolves); nothing to commit, so the migration is kept as it is.
      await runInstaller(installer, { projectRoot: root })
      expect(read(root, MIGRATION_PATH)).toBe(first)
    })

    it('refuses an unreadable config/tenancy.ts unless an answer settles it', async () => {
      const root = skeleton()
      writeFileSync(
        join(root, 'config', 'tenancy.ts'),
        "export default { enabled: process.env['TEAMS'] === 'on' }\n",
      )
      const error = await refusal(runInstaller(installer, { projectRoot: root }))
      expect(error.code).toBe('webhooks.install.tenancy_unreadable')
      expect(error.message).toContain('install:webhooks --tenancy, or --no-tenancy')
      expect(existsSync(join(root, MIGRATION_PATH))).toBe(false)
      await runInstaller(installer, { projectRoot: root, answers: { tenancy: false } })
      expect(read(root, MIGRATION_PATH)).not.toContain('t.tenant(')
    })
  })

  it("uses the app's tenant column, and refuses an unsafe one", async () => {
    const root = skeleton(true, 'team_id')
    await runInstaller(installer, { projectRoot: root })
    const replay = await replayInSandbox(join(root, 'database', 'migrations'))
    for (const name of TENANT_TABLES) {
      const table = replay.state.tables.find((t) => t.name === name)
      expect(table?.columns.find((c) => c.tenant === true)?.name).toBe('team_id')
    }
    expect(() => migrationSource(true, "x'); drop")).toThrow(/lowercase column name/)
  })

  it('lists the provider in bootstrap/providers.ts and the config in config/index.ts', async () => {
    const root = skeleton()
    await runInstaller(installer, { projectRoot: root })
    const providers = read(root, join('bootstrap', 'providers.ts'))
    expect(providers).toContain("from '@strutvane/webhooks/provider'")
    expect(providers).toMatch(/\[AppServiceProvider, WebhooksServiceProvider\]/)
    expect(read(root, join('config', 'index.ts'))).toContain("from './webhooks.ts'")
  })

  it('refuses, changing nothing, when the app already declares one of its tables', async () => {
    for (const [file, source, table] of [
      [
        join('database', 'migrations', '2026_01_01_000000_create_hooks.ts'),
        "schema.create('webhook_endpoints', (t) => { t.id() })",
        'webhook_endpoints',
      ],
      [
        join('app', 'models', 'nested', 'tenant.model.ts'),
        "export class Hook extends Model('webhook_tenants', {}) {}",
        'webhook_tenants',
      ],
      [
        join('database', 'migrations', 'raw.mjs'),
        'await db.run(`CREATE TABLE IF NOT EXISTS public."webhook_receipts" (id int)`)',
        'webhook_receipts',
      ],
      [
        join('database', 'migrations', 'rename.ts'),
        "schema.rename('old_log', 'webhook_attempts')",
        'webhook_attempts',
      ],
    ] as const) {
      const root = skeleton()
      mkdirSync(join(root, file, '..'), { recursive: true })
      writeFileSync(join(root, file), source)
      const before = read(root, join('bootstrap', 'providers.ts'))
      const refused = await refusal(runInstaller(installer, { projectRoot: root }))
      expect(refused.code, file).toBe('webhooks.install.table_clash')
      expect(refused.message).toContain(`"${table}"`)
      expect(refused.message).toContain('schema.rename')
      expect(read(root, join('bootstrap', 'providers.ts'))).toBe(before)
      expect(existsSync(join(root, CONFIG_PATH))).toBe(false)
      expect(existsSync(join(root, MIGRATION_PATH))).toBe(false)
    }
  })

  it('names every clash, ignores columns and other files, and skips its own migration', async () => {
    const root = skeleton()
    writeFileSync(
      join(root, 'database', 'migrations', 'a.ts'),
      "schema.table('webhook_deliveries')",
    )
    writeFileSync(join(root, 'database', 'migrations', 'b.ts'), "Model('webhook_endpoints')")
    expect((await refusal(runInstaller(installer, { projectRoot: root }))).message).toMatch(
      /"webhook_deliveries" \(in database\/migrations\/a\.ts\)\. Also: "webhook_endpoints" in database\/migrations\/b\.ts/,
    )
    const clean = skeleton()
    writeFileSync(
      join(clean, 'database', 'migrations', 'cols.ts'),
      "schema.create('audits', (t) => { t.text('webhook_endpoints') })",
    )
    writeFileSync(
      join(clean, 'database', 'migrations', 'notes.md'),
      "schema.create('webhook_tenants')",
    )
    expect((await runInstaller(installer, { projectRoot: clean })).committed).toBe(true)
    // Its own migration declares every table: installing again is still fine.
    expect(await checkIdempotent(installer, { projectRoot: clean })).toEqual([])
    expect(await findTableClashes(clean, [MIGRATION_PATH])).toEqual([])
    expect((await findTableClashes(clean, [])).map((clash) => clash.path)).toEqual(
      WEBHOOK_TABLES.map(() => MIGRATION_PATH),
    )
  })

  it('fails closed when a folder it must check cannot be read', async () => {
    const root = skeleton()
    rmSync(join(root, 'app', 'models'), { recursive: true, force: true })
    writeFileSync(join(root, 'app', 'models'), 'not a folder')
    const refused = await refusal(runInstaller(installer, { projectRoot: root }))
    expect(refused.code).toBe('webhooks.install.scan_failed')
    expect(refused.message).toContain('app/models')
    expect(existsSync(join(root, CONFIG_PATH))).toBe(false)
  })

  it('follows linked folders (once each, so loops end) and refuses what it cannot check', async () => {
    // A shared migrations folder linked in (a junction on Windows, a symlink elsewhere).
    const shared = tempDir('webhooks-shared-')
    writeFileSync(join(shared, 'hooks.ts'), "schema.create('webhook_endpoints', () => {})")
    const root = skeleton()
    symlinkSync(shared, join(root, 'database', 'migrations', 'shared'), 'junction')
    const refused = await refusal(runInstaller(installer, { projectRoot: root }))
    expect(refused.code).toBe('webhooks.install.table_clash')
    expect(refused.message).toContain('database/migrations/shared/hooks.ts')
    // A link back to its own parent: visited once, the scan ends, the install goes on.
    const loop = skeleton()
    symlinkSync(join(loop, 'database'), join(loop, 'database', 'migrations', 'up'), 'junction')
    expect((await runInstaller(installer, { projectRoot: loop })).committed).toBe(true)
    // Nested deeper than any real migrations folder: refused, not skipped.
    const deep = skeleton()
    const nested = join(deep, 'app', 'models', ...Array.from({ length: 10 }, (_, i) => `d${i}`))
    mkdirSync(nested, { recursive: true })
    writeFileSync(join(nested, 'm.ts'), "Model('webhook_tenants')")
    const tooDeep = await refusal(runInstaller(installer, { projectRoot: deep }))
    expect(tooDeep.code).toBe('webhooks.install.scan_failed')
    expect(tooDeep.message).toContain('TOO_DEEP')
    expect(existsSync(join(deep, CONFIG_PATH))).toBe(false)
  })

  it('finds table names in source text, and only table names', () => {
    expect(webhookTablesIn("schema.create('webhook_tenants', (t) => {})")).toEqual([
      'webhook_tenants',
    ])
    expect(webhookTablesIn('CREATE TABLE [dbo].[Webhook_Endpoints] (id int)')).toEqual([
      'webhook_endpoints',
    ])
    expect(webhookTablesIn("t.text('webhook_endpoints'); db.query('webhook_receipts')")).toEqual([])
    expect(webhookTablesIn("schema.create('webhooks', () => {})")).toEqual([])
    expect(WEBHOOK_TABLES).toHaveLength(5)
    expect(
      new WebhooksInstallError('webhooks.install.scan_failed', { path: 'x', code: 'EACCES' })
        .message,
    ).toContain('Could not read x (EACCES)')
  })

  it("is idempotent and keeps the app's own files", async () => {
    const root = skeleton()
    writeFileSync(join(root, CONFIG_PATH), '// mine\nexport default {}\n')
    await runInstaller(installer, { projectRoot: root })
    expect(read(root, CONFIG_PATH)).toBe('// mine\nexport default {}\n')
    expect(await checkIdempotent(installer, { projectRoot: root })).toEqual([])
  })

  it('uninstalls the provider and config entry, and keeps files and data', async () => {
    const root = skeleton()
    await runInstaller(installer, { projectRoot: root })
    await runInstaller(installer, { projectRoot: root, mode: 'uninstall' })
    expect(read(root, 'bootstrap/providers.ts')).toBe(PROVIDERS)
    expect(read(root, 'config/index.ts')).toBe(CONFIG_INDEX)
    expect(read(root, MIGRATION_PATH)).toContain("'webhook_receipts'")
    expect(read(root, POLICY_PATH)).toBe(POLICY_SOURCE)
  })

  it.each([false, true])(
    'the written migration replays in the framework sandbox (tenancy %s)',
    async (tenancy) => {
      const root = skeleton(tenancy)
      await runInstaller(installer, { projectRoot: root })
      const replay = await replayInSandbox(join(root, 'database', 'migrations'))
      for (const name of TENANT_TABLES) {
        const table = replay.state.tables.find((t) => t.name === name)
        expect(table?.internal).toBe(true)
        expect(table?.columns.some((c) => c.tenant === true)).toBe(tenancy)
      }
      const receipts = replay.state.tables.find((t) => t.name === 'webhook_receipts')
      expect(receipts?.columns.some((c) => c.tenant === true)).toBe(false)
      expect(replay.migrations.map((m) => m.name)).toEqual([
        MIGRATION_FILE_NAME.replace(/\.ts$/, ''),
      ])
    },
  )

  it('writes a config that resolves and a policy that denies', async () => {
    // Inside the package (not the OS temp folder), so the files' framework imports resolve.
    const dir = mkdtempSync(join(import.meta.dirname, '.generated-'))
    try {
      writeFileSync(join(dir, 'webhooks.ts'), CONFIG_SOURCE)
      writeFileSync(join(dir, 'webhook-endpoint.policy.ts'), POLICY_SOURCE)
      const config = (await import(pathToFileURL(join(dir, 'webhooks.ts')).href)) as {
        default: { build(env: unknown): unknown }
      }
      const settings = resolveSettings(config.default.build({}))
      expect(settings.delivery.maxAttempts).toBe(10)
      expect(settings.endpoints.allow).toEqual([])
      const policy = (await import(
        pathToFileURL(join(dir, 'webhook-endpoint.policy.ts')).href
      )) as {
        default: new () => Record<string, (user: unknown, context?: unknown) => boolean>
      }
      const instance = new policy.default()
      const admin = { id: '1', roles: ['admin'] }
      for (const method of ['viewAny', 'create', 'update', 'delete'])
        expect(
          instance[method]?.(admin, { url: 'https://x.example.com', description: '', events: [] }),
        ).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
