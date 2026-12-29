/**
 * The `strutvane.commands` module (package.json): `webhooks:retry`, `webhooks:prune` and
 * `webhooks:reseal` as the CLI loads them.
 *
 * **Why this exists (acceptance A-14, 2026-12-29).** `node strut` builds its command table from
 * the built-ins, each installed package's `strutvane.commands` module and the app's own
 * `withCommands([…])`. It does **not** run providers to find commands, so the commands
 * `WebhooksServiceProvider` adds with `app.addCommand()` answered "Unknown command", and the
 * scheduled `webhooks:retry` (every minute) and `webhooks:prune` (daily) would have failed on
 * every run: deliveries were never retried. The CLI imports this module from the app's
 * `node_modules` (only from there: the framework's contribution rules), so every documented
 * command is found without booting anything.
 *
 * **One definition.** The names, descriptions, flags and examples come from
 * {@link webhookCommands} (the same list the provider adds), and each command, when it runs,
 * boots the app and runs the provider's own command of that name, with the provider's wiring
 * (service, receipts store, tenancy, logger). Nothing is defined twice, so the two can't drift.
 * The app's `commands` already run each one with no tenant (an operator's tool); the per-tenant
 * work inside is unchanged.
 *
 * Failure scenarios:
 * - **No `bootstrap/app.ts`:** the framework's own `missing_bootstrap` error, with its hint.
 * - **The app fails to boot** (an invalid `config/webhooks.ts`): the boot error; the app is still
 *   shut down, so an open connection never keeps the process alive.
 * - **The provider is not listed** in `bootstrap/providers.ts`: `webhooks_not_installed`, saying
 *   how to list it, instead of a silent no-op.
 *
 * @module
 */
import { type Application, loadApplication } from '@strutvane/framework'
import type { AnyCommand } from '@strutvane/framework/console'
import { webhookCommands } from './commands.ts'
import { WebhooksError } from './errors.ts'

/** How a command reaches the app (tests replace the loader). */
export interface CliDeps {
  /** Import `<root>/bootstrap/app.ts` without booting it. Default: the framework's loader. */
  readonly load: (root: string) => Promise<Application>
}

const DEFAULT_DEPS: CliDeps = { load: loadApplication }

/** Options for reading the command definitions only: nothing in them may run here. */
function inert(): never {
  throw new Error('A webhooks command definition was run outside a booted app.')
}

/**
 * The definitions of every webhooks command (names, flags, help), without an app.
 *
 * @example
 * commandDefinitions().map((c) => c.name) // ['webhooks:retry', 'webhooks:prune', 'webhooks:reseal']
 */
export function commandDefinitions(): readonly AnyCommand[] {
  return webhookCommands({
    service: inert,
    receipts: inert,
    run: inert,
    now: inert,
    logger: inert,
    tenancy: false,
  })
}

/**
 * Every webhooks command as the CLI runs it: each boots the app, runs the provider's command of
 * the same name and shuts the app down.
 *
 * @example
 * const names = cliCommands().map((c) => c.name)
 */
export function cliCommands(deps: CliDeps = DEFAULT_DEPS): AnyCommand[] {
  return commandDefinitions().map(
    (definition): AnyCommand => ({
      ...definition,
      async run(ctx) {
        const app = await deps.load(ctx.requireProject().root)
        try {
          await app.boot()
          const command = app.commands.find((candidate) => candidate.name === definition.name)
          if (command === undefined)
            throw new WebhooksError('webhooks_not_installed', {
              message: `${definition.name} needs WebhooksServiceProvider, which bootstrap/providers.ts does not list.`,
            })
          return await command.run(ctx)
        } finally {
          // A failed or half-finished boot may hold connections too.
          if (app.state === 'booted' || app.state === 'failed' || app.state === 'booting')
            await app.shutdown().catch(() => undefined)
        }
      },
    }),
  )
}

const commands: AnyCommand[] = cliCommands()

export default commands
