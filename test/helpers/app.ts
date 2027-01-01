/**
 * A real Strutvane application for the suites: the installer's own migration replayed through the
 * framework's sandbox, SQLite (`node:sqlite`) or PGlite (real PostgreSQL in WebAssembly), the real
 * HTTP kernel, ORM, policy registry, queue (the sync connection), event bus and HTTP client (faked
 * per test, or real with an injected resolver for the SSRF suite).
 */
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import {
  Application,
  type AuthUser,
  DatabaseConnectionToken,
  defineConfig,
  HttpClient,
  type Policy,
  PolicyRegistryToken,
  ServiceProvider,
} from '@strutvane/framework'
import {
  type Actor,
  HTTP_HOOKS,
  type HttpRequestHookPayload,
  type LogFields,
  type Logger,
  type LogLevel,
} from '@strutvane/framework/contracts'
import { type Clock, ClockToken, HooksToken, LoggerToken } from '@strutvane/framework/core'
import {
  Connection,
  Model,
  pgliteDriver,
  registerSchema,
  replayInSandbox,
  runMigrations,
  runWithoutTenant,
  runWithTenant,
  sql,
  sqliteDriver,
  unsafeRaw,
} from '@strutvane/framework/database'
import { afterEach } from 'vitest'
import { MIGRATION_FILE_NAME, migrationSource } from '../../src/install/stubs.ts'
import { WebhooksServiceProvider } from '../../src/provider.ts'
import type { WebhookService } from '../../src/service.ts'
import { WebhookHttpClientToken, WebhookServiceToken } from '../../src/tokens.ts'

/** A random app key per run (never a fixed one in the repo). */
export const APP_KEY: string = `base64:${randomBytes(32).toString('base64')}`

export const TENANT_A = '01937e2a-0000-7000-8000-00000000000a'
export const TENANT_B = '01937e2a-0000-7000-8000-00000000000b'

/** The receiver host the suites send to (faked, or resolved to 127.0.0.1 by the SSRF suite). */
export const HOOK_URL = 'https://hooks.receiver.example/in'

/** A logger that keeps every entry, for assertions. */
export class MemoryLogger implements Logger {
  readonly entries: { level: LogLevel; message: string; fields: LogFields | undefined }[] = []
  trace(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'trace', message, fields })
  }
  debug(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'debug', message, fields })
  }
  info(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'info', message, fields })
  }
  warn(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'warn', message, fields })
  }
  error(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'error', message, fields })
  }
  fatal(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'fatal', message, fields })
  }
  child(): Logger {
    return this
  }
  isLevelEnabled(): boolean {
    return true
  }
  async flush(): Promise<void> {}
  messages(level: LogLevel): string[] {
    return this.entries.filter((e) => e.level === level).map((e) => e.message)
  }
}

/** A clock the test moves by hand. */
export class StepClock implements Clock {
  #now: number
  constructor(start: number = Date.UTC(2026, 11, 28, 10, 0, 0)) {
    this.#now = start
  }
  now(): number {
    return this.#now
  }
  advance(ms: number): void {
    this.#now += ms
  }
}

export const MINUTE = 60_000
export const HOUR = 3_600_000

const temps: string[] = []
const cleanups: (() => Promise<void>)[] = []

/** A temporary folder, removed after the test. */
export function tempDir(prefix = 'webhooks-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

/** Run `cleanup` after the current test. */
export function onCleanup(cleanup: () => Promise<void>): void {
  cleanups.push(cleanup)
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined)
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** An actor as the auth package would resolve it. */
export function actor(id: string, roles: readonly string[] = ['member'], tenantId?: string): Actor {
  return {
    id,
    type: 'user',
    roles: [...roles],
    attrs: {},
    ...(tenantId === undefined ? {} : { tenantId }),
  } as Actor
}

/** The admin role the test policy allows. */
export const ADMIN: readonly string[] = ['webhook-admin']

const rolesOf = (user: AuthUser | null): readonly string[] =>
  user === null ? [] : ((user as Actor).roles ?? [])

/** The suites' policy: `webhook-admin` may do everything; `webhook-viewer` may only look. */
export const endpointPolicy: {
  viewAny(user: AuthUser | null): boolean
  create(
    user: AuthUser | null,
    draft: { readonly url: string; readonly events: readonly string[] },
  ): boolean
  update(user: AuthUser | null): boolean
  delete(user: AuthUser | null): boolean
} = {
  viewAny: (user) => {
    // A policy bug: denied, never allowed (only a literal true allows).
    if (rolesOf(user).includes('boom')) throw new Error('policy bug')
    return rolesOf(user).includes('webhook-admin') || rolesOf(user).includes('webhook-viewer')
  },
  // Draft rules an app might write: no "denied" hosts, and only owners subscribe to audit.logged.
  create: (user, draft) =>
    rolesOf(user).includes('webhook-admin') &&
    !draft.url.includes('denied') &&
    (!draft.events.includes('audit.logged') || rolesOf(user).includes('webhook-owner')),
  update: (user) => rolesOf(user).includes('webhook-admin'),
  delete: (user) => rolesOf(user).includes('webhook-admin'),
}

const APP_TABLES = (
  tenancy: boolean,
): string => `import { migration } from '@strutvane/framework/schema'
export default migration({
  up(schema) {
    schema.create('posts', (t) => {
      t.id()
${tenancy ? '      t.tenant()\n' : ''}      t.string('title')
      t.string('secret_note')
    })
  },
  down(schema) {
    schema.dropIfExists('posts')
  },
})
`

type Replay = Awaited<ReturnType<typeof replayInSandbox>>
const replays = new Map<boolean, Promise<Replay>>()

function replayFor(tenancy: boolean): Promise<Replay> {
  let found = replays.get(tenancy)
  if (found === undefined) {
    found = (async () => {
      const dir = mkdtempSync(join(tmpdir(), 'webhooks-migrations-'))
      writeFileSync(join(dir, '2026_01_01_000000_create_posts_table.ts'), APP_TABLES(tenancy))
      writeFileSync(join(dir, MIGRATION_FILE_NAME), migrationSource(tenancy))
      try {
        return await replayInSandbox(dir, { timeoutMs: 60_000 })
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })()
    replays.set(tenancy, found)
  }
  return found
}

/** The suites' default `config/webhooks.ts`. */
export const DEFAULT_SETTINGS: Readonly<Record<string, unknown>> = {
  events: {
    'invoice.paid': { description: 'An invoice was paid', fields: ['id', 'total'] },
    'invoice.refunded': { description: 'An invoice was refunded' },
    'post.created': { description: 'A post was created', fields: ['id', 'title'] },
    'audit.logged': { description: 'Not bridged from the bus', listen: false },
  },
}

export type EngineName = 'sqlite' | 'pglite'

export interface WebhooksAppOptions {
  readonly engine?: EngineName
  readonly tenancy?: boolean
  /** `config/webhooks.ts` (`null`: none at all). */
  readonly settings?: Readonly<Record<string, unknown>> | null
  /** On PGlite: switch to a non-owner role after migrating (RLS applies to it). */
  readonly runtimeRole?: boolean
  /** Runs after the app is created and before it boots (bind fakes here). */
  readonly before?: (app: Application) => void
  /** Bind no faked delivery client (the SSRF suite binds its own real one). */
  readonly realHttp?: boolean
  readonly migrationTenancy?: boolean
  /** No migration at all (the "not migrated" scenario). */
  readonly skipMigrations?: boolean
  /** Extra app routes under `/api` (the incoming-webhook suites add theirs here). */
  readonly routes?: Parameters<Application['addRoutes']>[0]
  /** Other config files (`config/<key>.ts`), as plain data: `{ queue: { default: 'memory' } }`. */
  readonly config?: Readonly<Record<string, Readonly<Record<string, unknown>>>>
}

export interface WebhooksApp {
  readonly app: Application
  readonly logger: MemoryLogger
  readonly clock: StepClock
  readonly connection: Connection
  readonly http: HttpClient
  service(): WebhookService
  call(
    method: string,
    path: string,
    init?: {
      readonly actor?: Actor | null
      readonly body?: unknown
      readonly raw?: string
      readonly headers?: Readonly<Record<string, string>>
    },
  ): Promise<Response>
  json(
    method: string,
    path: string,
    init?: Parameters<WebhooksApp['call']>[2],
  ): Promise<{ status: number; body: Record<string, unknown>; headers: Headers }>
  rows(table: string, tenant?: string): Promise<Record<string, unknown>[]>
  create(
    table: string,
    values: Readonly<Record<string, unknown>>,
    tenant?: string,
  ): Promise<Record<string, unknown>>
  inApp<T>(work: () => Promise<T>, tenant?: string): Promise<T>
}

type UntypedModel = (table: string) => {
  forceCreate(input: Readonly<Record<string, unknown>>): Promise<Record<string, unknown>>
}

/**
 * Boot an app with the webhooks provider (see the module docs).
 *
 * @example
 * const fx = await webhooksApp({ tenancy: true })
 */
export async function webhooksApp(options: WebhooksAppOptions = {}): Promise<WebhooksApp> {
  const tenancy = options.tenancy ?? false
  const engine = options.engine ?? 'sqlite'
  const basePath = tempDir('webhooks-app-')
  for (const dir of [
    ['storage', 'framework'],
    ['storage', 'logs'],
  ])
    mkdirSync(join(basePath, ...dir), { recursive: true })
  const connection =
    engine === 'sqlite'
      ? new Connection(sqliteDriver(':memory:'))
      : new Connection(pgliteDriver(await PGlite.create()))
  cleanups.push(() => connection.close())
  if (options.skipMigrations !== true) {
    const replay = await replayFor(options.migrationTenancy ?? tenancy)
    await runMigrations(connection, replay)
    registerSchema({
      version: 1,
      tables: Object.fromEntries(replay.state.tables.map((table) => [table.name, table])),
    })
  } else registerSchema({ version: 1, tables: {} })
  const runtimeRole = options.runtimeRole === true && engine === 'pglite'
  if (runtimeRole) {
    await runWithoutTenant('test setup', async () => {
      await connection.run(sql`CREATE ROLE app_runtime NOLOGIN`)
      await connection.run(sql`GRANT USAGE ON SCHEMA public TO app_runtime`)
      await connection.run(
        sql`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_runtime`,
      )
      await connection.run(
        sql`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO app_runtime`,
      )
      await connection.run(sql`SET ROLE app_runtime`)
    })
  }
  const routes = options.routes
  class TestProvider extends ServiceProvider {
    override register(app: Application): void {
      if (routes !== undefined) app.addRoutes(routes, { prefix: '/api', group: 'api' })
    }
    override boot(app: Application): void {
      // The auth package's job in a real app: the actor's tenant becomes the request's tenant.
      app.make(HooksToken).on(
        HTTP_HOOKS.request,
        (payload) => {
          const p = payload as HttpRequestHookPayload
          const tenantId = (p.actor as { tenantId?: string } | null)?.tenantId
          if (tenantId === undefined) return undefined
          return { ...p, tenant: { id: tenantId } } as HttpRequestHookPayload
        },
        { name: 'test.tenant' },
      )
      app
        .make(PolicyRegistryToken)
        .register({ name: 'WebhookEndpoint' }, endpointPolicy as unknown as Policy<unknown>)
    }
  }
  const settings = options.settings === undefined ? DEFAULT_SETTINGS : options.settings
  const app = Application.configure({
    basePath,
    env: { APP_ENV: 'testing', APP_KEY, APP_URL: 'http://localhost' },
  })
    .withConfig({
      app: defineConfig(() => ({
        name: 'webhooks',
        env: 'testing',
        debug: false,
        url: 'http://localhost',
        key: APP_KEY,
      })),
      tenancy: defineConfig(() => ({ enabled: tenancy, column: 'tenant_id' })),
      ...(settings === null ? {} : { webhooks: defineConfig(() => settings) }),
      ...Object.fromEntries(
        Object.entries(options.config ?? {}).map(([key, value]) => [
          key,
          defineConfig(() => value),
        ]),
      ),
    })
    .withProviders([WebhooksServiceProvider, TestProvider])
    .create()
  const logger = new MemoryLogger()
  const clock = new StepClock()
  app.container.value(LoggerToken, logger)
  app.container.value(ClockToken, clock)
  app.container.value(DatabaseConnectionToken, connection)
  if (options.realHttp !== true) {
    const http = new HttpClient()
    http.fake({ '*': { status: 204 } }).preventStrayRequests()
    app.container.value(WebhookHttpClientToken, http)
  }
  options.before?.(app)
  await app.boot()
  cleanups.push(async () => {
    await app.shutdown()
  })
  const call: WebhooksApp['call'] = (method, path, init = {}) => {
    const { actor: who = null, body, raw, headers = {} } = init
    const text = raw ?? (body === undefined ? undefined : JSON.stringify(body))
    return app.handle(
      new Request(path.startsWith('http') ? path : `http://localhost${path}`, {
        method,
        ...(text === undefined
          ? { headers }
          : { body: text, headers: { 'content-type': 'application/json', ...headers } }),
      }),
      { testing: { withoutCsrf: true, ...(who === null ? {} : { actor: who }) } },
    )
  }
  const inApp = <T>(work: () => Promise<T>, tenant?: string): Promise<T> =>
    app.run(() => (tenant === undefined ? work() : runWithTenant(tenant, work)))
  return {
    app,
    logger,
    clock,
    connection,
    get http() {
      return app.make(WebhookHttpClientToken)
    },
    service: () => app.make(WebhookServiceToken),
    call,
    async json(method, path, init) {
      const response = await call(method, path, init)
      const text = await response.text()
      return {
        status: response.status,
        headers: response.headers,
        body: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>),
      }
    },
    async rows(table, tenant) {
      const read = () =>
        connection.run(
          unsafeRaw('test inspection', sql`SELECT * FROM ${sql.id(table)} ORDER BY 1`),
          tenant === undefined ? {} : { tenantId: tenant },
        )
      const result = await runWithoutTenant('test inspection', async () => {
        if (tenant !== undefined || !runtimeRole) return read()
        // Without a tenant, RLS shows the runtime role no rows, and framework 0.8 refuses such a
        // read (framework#188). Inspect every tenant's rows as the owner (PGlite's superuser)
        // instead, then go back to the runtime role.
        await connection.run(sql`RESET ROLE`)
        try {
          return await read()
        } finally {
          await connection.run(sql`SET ROLE app_runtime`)
        }
      })
      return result.rows.map((row) => ({ ...row }))
    },
    async create(table, values, tenant) {
      const make = () => (Model as unknown as UntypedModel)(table).forceCreate(values)
      const row = await app.run(() =>
        tenant === undefined ? runWithoutTenant('test seed', make) : runWithTenant(tenant, make),
      )
      return { ...row }
    },
    inApp,
  }
}

/** Create an endpoint through the service (inside the app and tenant). */
export async function endpoint(
  fx: WebhooksApp,
  values: { readonly url?: string; readonly events?: readonly string[] } = {},
  tenant?: string,
): Promise<{ readonly id: string; readonly secret: string }> {
  const created = await fx.inApp(
    () =>
      fx.service().createEndpoint({
        url: values.url ?? HOOK_URL,
        description: 'test',
        events: values.events ?? ['invoice.paid'],
      }),
    tenant,
  )
  return { id: created.endpoint.id, secret: created.secret }
}

/** A UUID no row has (the shape of a public id, for "missing" and "another team's" cases). */
export const MISSING_ID = '0193b2a4-c0de-7000-8000-00000000ffff'

/**
 * The public ids (uuid column) of a table's rows, oldest first: the ids the admin API takes in
 * URLs, filters and cursors.
 *
 * @example
 * const [first] = await publicIds(fx, 'webhook_endpoints')
 */
export async function publicIds(
  fx: WebhooksApp,
  table: 'webhook_endpoints' | 'webhook_deliveries',
  tenant?: string,
): Promise<string[]> {
  const rows = await fx.rows(table, tenant)
  return rows.sort((a, b) => Number(a['id']) - Number(b['id'])).map((row) => String(row['uuid']))
}

/** The public id of the row with internal id `id` (1-based insertion order in a fresh app). */
export async function publicIdOf(
  fx: WebhooksApp,
  table: 'webhook_endpoints' | 'webhook_deliveries',
  id: number,
  tenant?: string,
): Promise<string> {
  const rows = await fx.rows(table, tenant)
  const row = rows.find((candidate) => Number(candidate['id']) === id)
  if (row === undefined) throw new Error(`no ${table} row ${id}`)
  return String(row['uuid'])
}
