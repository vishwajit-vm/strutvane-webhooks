/**
 * The installer through the framework's real installer kit on a skeleton-shaped app: what it
 * writes, tenancy detection, idempotence, a clean uninstall, and that the written files work (the
 * migration replays, the config resolves, the policy denies).
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { replayInSandbox } from '@strutvane/framework/database'
import { checkIdempotent, runInstaller } from '@strutvane/framework/devkit'
import { describe, expect, it } from 'vitest'
import {
  CONFIG_PATH,
  CONFIG_SOURCE,
  MIGRATION_FILE_NAME,
  MIGRATION_PATH,
  migrationSource,
  POLICY_PATH,
  POLICY_SOURCE,
} from '../src/install/stubs.ts'
import installerDefault, { installer } from '../src/installer.ts'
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
