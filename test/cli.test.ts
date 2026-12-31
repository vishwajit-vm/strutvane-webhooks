/**
 * The `strutvane.commands` module (acceptance A-14): the CLI must find every command the README,
 * the installer and the schedule name.
 *
 * - **Drift:** the framework's own discovery (`runCli` on a project that depends on this package)
 *   lists every `node strut webhooks:…` the README and the sources tell people to run, and every
 *   command the provider schedules. A command documented or scheduled later without being exported
 *   fails here instead of answering "Unknown command".
 * - **Running:** each command boots the app, runs the provider's command of the same name, and
 *   always shuts the app down (also when the boot fails or the provider is missing).
 */
import { cpSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Application } from '@strutvane/framework'
import {
  type AnyCommand,
  BUILTIN_COMMANDS,
  CLI_VERSION,
  commandProblems,
  runCli,
} from '@strutvane/framework/console'
import { describe, expect, it } from 'vitest'
import cliDefault, { cliCommands, commandDefinitions } from '../src/cli.ts'
import { WebhooksError } from '../src/errors.ts'
import { tempDir, webhooksApp } from './helpers/app.ts'

const ROOT = join(import.meta.dirname, '..')
const MANIFEST = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
  readonly name: string
  readonly strutvane: { readonly commands?: unknown }
}

function read(path: string): string {
  return readFileSync(join(ROOT, path), 'utf8')
}

function sources(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts'))
    .map((file) => read(join(dir, file)))
}

/** Every `node strut webhooks:…` the docs and the code tell people to run. */
function documented(): Set<string> {
  const names = new Set<string>()
  for (const text of [read('README.md'), ...sources('src')])
    for (const match of text.matchAll(/node strut (webhooks:[a-z][a-z0-9:-]*[a-z0-9])/g))
      names.add(String(match[1]))
  return names
}

/** Every `schedule.command('webhooks:…')` in the provider. */
function scheduled(): Set<string> {
  const names = new Set<string>()
  for (const match of read('src/provider.ts').matchAll(/schedule\.command\('([^']+)'/g))
    names.add(String(match[1]))
  return names
}

/**
 * A project that depends on this package, installed the way npm would: `node_modules/
 * @strutvane/webhooks` with this package.json. Its `strutvane.commands` file re-exports the
 * sources (the build runs after the tests), so the framework's real loader imports it.
 */
function projectWithPackage(): string {
  const root = tempDir('webhooks-cli-')
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({
      name: 'shop',
      private: true,
      type: 'module',
      // @strutvane/cli marks the folder as a project for the CLI (no bootstrap/app.ts to load).
      dependencies: { '@strutvane/cli': '^0.5.0', [MANIFEST.name]: '^0.1.0' },
    }),
  )
  const dir = join(root, 'node_modules', '@strutvane', 'webhooks')
  const declared = String(MANIFEST.strutvane.commands)
  mkdirSync(join(dir, declared, '..'), { recursive: true })
  cpSync(join(ROOT, 'package.json'), join(dir, 'package.json'))
  writeFileSync(
    join(dir, declared),
    `export { default } from ${JSON.stringify(pathToFileURL(join(ROOT, 'src', 'cli.ts')).href)}\n`,
  )
  return root
}

/** The command names `node strut list --json` shows in `root`. */
async function listed(root: string): Promise<{ names: Set<string>; output: string }> {
  let output = ''
  const code = await runCli({
    argv: ['list', '--json'],
    cwd: root,
    builtins: BUILTIN_COMMANDS,
    version: CLI_VERSION,
    streams: {
      stdout: (text) => {
        output += text
      },
      stderr: (text) => {
        output += text
      },
    },
  })
  expect(code, output).toBe(0)
  return { names: new Set(output.match(/webhooks:[a-z][a-z0-9:-]*[a-z0-9]/g) ?? []), output }
}

describe('the strutvane.commands module (A-14)', () => {
  it('is declared in package.json and points at the built commands module', () => {
    expect(MANIFEST.strutvane.commands).toBe('./dist/commands.mjs')
    expect(read('tsdown.config.ts')).toContain("commands: 'src/cli.ts'")
  })

  it('exports valid commands, the same list the provider adds', () => {
    expect(cliDefault.map((c) => c.name)).toEqual([
      'webhooks:retry',
      'webhooks:prune',
      'webhooks:reseal',
    ])
    for (const command of cliDefault) expect(commandProblems(command)).toEqual([])
    const definitions = commandDefinitions()
    for (const [index, command] of cliDefault.entries()) {
      expect(command.flags).toEqual(definitions[index]?.flags)
      expect(command.description).toBe(definitions[index]?.description)
    }
  })

  it('the framework finds every documented and every scheduled command (drift)', async () => {
    const { names, output } = await listed(projectWithPackage())
    const wanted = new Set([...documented(), ...scheduled()])
    expect(wanted.size).toBeGreaterThanOrEqual(3)
    for (const name of wanted) expect(names.has(name), `${name} in:\n${output}`).toBe(true)
  })

  it('the definitions refuse to run outside a booted app', async () => {
    const [retry] = commandDefinitions()
    await expect(
      retry?.run({ flags: {}, out: {} } as unknown as Parameters<AnyCommand['run']>[0]),
    ).rejects.toThrow('outside a booted app')
  })
})

function ctx(root: string): Parameters<AnyCommand['run']>[0] {
  const lines: string[] = []
  const out = {
    lines,
    success: (text: string) => lines.push(text),
    info: (text: string) => lines.push(text),
    warn: (text: string) => lines.push(text),
    line: (text = '') => lines.push(text),
  }
  return {
    command: 'test',
    args: {},
    flags: {},
    extraFlags: {},
    out,
    requireProject: () => ({ root, packageJson: {} }),
  } as unknown as Parameters<AnyCommand['run']>[0]
}

/** An app stand-in: records boot and shutdown, and serves the given commands. */
function fakeApp(
  options: { readonly bootFails?: boolean; readonly commands?: readonly AnyCommand[] } = {},
): { readonly app: Application; readonly calls: string[] } {
  const calls: string[] = []
  let state = 'created'
  const app = {
    get state() {
      return state
    },
    get commands() {
      return options.commands ?? []
    },
    async boot() {
      calls.push('boot')
      if (options.bootFails === true) {
        state = 'failed'
        throw new Error('config/webhooks.ts: retentionDays must be a whole number.')
      }
      state = 'booted'
    },
    async shutdown() {
      calls.push('shutdown')
      state = 'stopped'
    },
  }
  return { app: app as unknown as Application, calls }
}

describe('running a command', () => {
  it('boots the app, runs the provider command of that name, and shuts down', async () => {
    const real = (await webhooksApp()).app
    const calls: string[] = []
    // The fixture app is booted already: record boot and shutdown instead of running them again.
    const app = new Proxy(real, {
      get(target, key) {
        if (key === 'boot')
          return async () => {
            calls.push('boot')
          }
        if (key === 'shutdown')
          return async () => {
            calls.push('shutdown')
          }
        const value: unknown = Reflect.get(target, key, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    const roots: string[] = []
    const [retry] = cliCommands({
      load: async (root) => {
        roots.push(root)
        return app
      },
    })
    const context = ctx('/srv/shop')
    const outcome = await retry?.run(context)
    expect(roots).toEqual(['/srv/shop'])
    expect(calls).toEqual(['boot', 'shutdown'])
    expect(outcome?.data).toEqual({ attempted: 0, succeeded: 0 })
    expect((context.out as unknown as { lines: string[] }).lines.join('\n')).toContain(
      'Attempted 0 delivery(ies)',
    )
  })

  it('answers webhooks_not_installed when the provider is not listed, and shuts down', async () => {
    const { app, calls } = fakeApp()
    const [, prune] = cliCommands({ load: async () => app })
    const error = await Promise.resolve()
      .then(() => prune?.run(ctx('/srv/shop')))
      .catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(WebhooksError)
    expect((error as WebhooksError).code).toBe('webhooks_not_installed')
    expect((error as WebhooksError).message).toContain('webhooks:prune')
    expect((error as WebhooksError).hint).toContain('bootstrap/providers.ts')
    expect(calls).toEqual(['boot', 'shutdown'])
  })

  it('passes a boot failure on, and still shuts the app down', async () => {
    const { app, calls } = fakeApp({ bootFails: true })
    const [, , reseal] = cliCommands({ load: async () => app })
    await expect(reseal?.run(ctx('/srv/shop'))).rejects.toThrow('retentionDays')
    expect(calls).toEqual(['boot', 'shutdown'])
  })

  it('a failing shutdown never hides the command result', async () => {
    const delegated: AnyCommand = {
      ...(commandDefinitions()[0] as AnyCommand),
      run: async () => ({ data: { ok: true } }),
    }
    const { app } = fakeApp({ commands: [delegated] })
    const failing = new Proxy(app, {
      get(target, key) {
        if (key === 'shutdown') return async () => Promise.reject(new Error('pool closed'))
        return Reflect.get(target, key, target)
      },
    })
    const [retry] = cliCommands({ load: async () => failing })
    expect((await retry?.run(ctx('/srv/shop')))?.data).toEqual({ ok: true })
  })
})
