/**
 * The table-name check `node strut install:webhooks` runs before it writes anything (RFC-0035
 * §10): the package's tables have **fixed names** (`webhook_endpoints`, `webhook_deliveries`,
 * `webhook_attempts`, `webhook_receipts`, `webhook_tenants`), and when the app already declares a
 * table with one of them the installer **refuses**, naming the clash and the fix.
 *
 * **Why refuse:** sharing the app's table would mix its rows with ours (and the package's direct
 * statements would touch them), and a second `schema.create(…)` would only fail later, at
 * `node strut migrate`, after the install had "succeeded". Refusing first leaves the app exactly as
 * it was (nothing is staged yet).
 *
 * **What counts as declaring a table** (in every `.ts`/`.mts`/`.cts`/`.js`/`.mjs`/`.cjs` file under
 * `database/migrations/` and `app/models/`, at any depth up to {@link MAX_DEPTH}):
 * - a schema or query-builder call on it: `schema.create('webhook_tenants', …)`, `.table(…)`,
 *   either name of `.rename(…)`;
 * - a model on it: `Model('webhook_endpoints', …)`;
 * - raw SQL creating it: `CREATE TABLE [IF NOT EXISTS] webhook_endpoints` (quoted or
 *   schema-qualified too).
 *
 * The package's own migration is skipped, so installing again still changes nothing. A column
 * with one of the names is not a table and doesn't count.
 *
 * **Fail closed:** a folder or file that exists but can't be read refuses the install too
 * (`webhooks.install.scan_failed`): an unchecked file could hold the clash. So do a dangling
 * link and a folder nested deeper than {@link MAX_DEPTH}. Symbolic links (and Windows junctions)
 * are followed, each real folder once, so a link loop ends.
 *
 * The devkit has no shared helper for this yet (RFC-0035 §11 gap 23); the scan follows the one
 * `@strutvane/settings` uses, so both behave the same until it moves into the framework.
 *
 * @module
 */
import type { Dirent } from 'node:fs'
import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { join } from 'node:path'
import {
  ATTEMPTS_TABLE,
  DELIVERIES_TABLE,
  ENDPOINTS_TABLE,
  RECEIPTS_TABLE,
  TENANTS_TABLE,
} from '../names.ts'

/** The tables the package creates. Fixed names: no installer option renames them. */
export const WEBHOOK_TABLES: readonly string[] = Object.freeze([
  ENDPOINTS_TABLE,
  DELIVERIES_TABLE,
  ATTEMPTS_TABLE,
  RECEIPTS_TABLE,
  TENANTS_TABLE,
])

/** The folders (relative to the project root) where an app declares tables. */
export const TABLE_DECLARATION_DIRS: readonly string[] = Object.freeze([
  'database/migrations',
  'app/models',
])

/** The source files scanned. */
const SOURCE_FILE = /\.(?:[cm]?ts|[cm]?js)$/

/** How deep the scan goes below each folder; anything deeper refuses the install (fail closed). */
export const MAX_DEPTH = 8

/** `.create('a'` / `.table('a'` / `.rename('a', 'b'`: the first one or two string arguments. */
const BUILDER_CALL =
  /\.\s*(?:create|createIfNotExists|table|rename)\s*\(\s*(['"`])([^'"`\n]+)\1(?:\s*,\s*(['"`])([^'"`\n]+)\3)?/g

/** `Model('a'`: a model class over a table. */
const MODEL_CALL = /\bModel\s*\(\s*(['"`])([^'"`\n]+)\1/g

/** `CREATE TABLE [IF NOT EXISTS] [schema.]name`, quoted with `"`, `` ` `` or `[ ]`, or bare. */
const CREATE_TABLE_SQL =
  /\bcreate\s+(?:temporary\s+|temp\s+)?table\s+(?:if\s+not\s+exists\s+)?((?:[`"[]?\w+[`"\]]?\.)?[`"[]?\w+[`"\]]?)/gi

/**
 * One table the app already declares under a name the package needs.
 *
 * @example
 * const clash: TableClash = { table: 'webhook_endpoints', path: 'app/models/webhook-endpoint.model.ts' }
 */
export interface TableClash {
  /** One of {@link WEBHOOK_TABLES}. */
  readonly table: string
  /** The project-relative POSIX path of the file that declares it. */
  readonly path: string
}

/** The install error codes and their messages (`:name` placeholders are ours: paths, tables). */
export const INSTALL_MESSAGES: Readonly<Record<WebhooksInstallErrorCode, string>> = Object.freeze({
  'webhooks.install.table_clash':
    'The app already declares a table named ":table" (in :path).:others The webhooks package needs that name for its own table and will not share it: rename the app’s table (a migration with schema.rename) and its model, then install again.',
  'webhooks.install.scan_failed':
    'Could not read :path (:code) while checking that the webhook table names are free. Fix its permissions (or remove it) and install again.',
  // The text comes from install/tenancy.ts (shared with the other add-on installers).
  'webhooks.install.tenancy_unreadable': ':detail',
  'webhooks.install.tenancy_mismatch': ':detail',
})

/** The stable codes of {@link WebhooksInstallError}. */
export type WebhooksInstallErrorCode =
  | 'webhooks.install.table_clash'
  | 'webhooks.install.scan_failed'
  | 'webhooks.install.tenancy_unreadable'
  | 'webhooks.install.tenancy_mismatch'

/**
 * Thrown when the install must stop; its message says how to fix it.
 *
 * @example
 * catch (error) { if (error instanceof WebhooksInstallError) console.error(error.message) }
 */
export class WebhooksInstallError extends Error {
  override readonly name = 'WebhooksInstallError'
  /** The stable code (a key of {@link INSTALL_MESSAGES}). */
  readonly code: WebhooksInstallErrorCode

  constructor(
    code: WebhooksInstallErrorCode,
    params: Readonly<Record<string, string>>,
    options?: { readonly cause?: unknown },
  ) {
    let message = INSTALL_MESSAGES[code]
    for (const [name, value] of Object.entries(params))
      message = message.replaceAll(`:${name}`, value)
    super(message, options)
    this.code = code
  }
}

/** `public.Webhook_Endpoints`, `"webhook_endpoints"`, `[webhook_endpoints]` → `webhook_endpoints`. */
function bareName(name: string): string {
  const last = name.split('.').at(-1) ?? name
  return last
    .replace(/[`"[\]]/g, '')
    .trim()
    .toLowerCase()
}

/**
 * The package's table names that `source` declares (see the module docs), each once, in
 * {@link WEBHOOK_TABLES} order. Pure, so it is easy to test.
 *
 * @example
 * webhookTablesIn("schema.create('webhook_tenants', (t) => { t.id() })") // ['webhook_tenants']
 * webhookTablesIn("t.text('webhook_endpoints')") // []
 */
export function webhookTablesIn(source: string): string[] {
  const named = new Set<string>()
  for (const match of source.matchAll(BUILDER_CALL)) {
    if (match[2] !== undefined) named.add(bareName(match[2]))
    if (match[4] !== undefined) named.add(bareName(match[4]))
  }
  for (const match of source.matchAll(MODEL_CALL))
    if (match[2] !== undefined) named.add(bareName(match[2]))
  for (const match of source.matchAll(CREATE_TABLE_SQL))
    if (match[1] !== undefined) named.add(bareName(match[1]))
  return WEBHOOK_TABLES.filter((table) => named.has(table))
}

function scanFailed(path: string, error: unknown): WebhooksInstallError {
  const raw = (error as { readonly code?: unknown } | undefined)?.code
  const code = typeof raw === 'string' && /^[A-Z0-9_]{1,32}$/.test(raw) ? raw : 'error'
  return new WebhooksInstallError('webhooks.install.scan_failed', { path, code }, { cause: error })
}

async function entriesOf(root: string, dir: string): Promise<Dirent[] | undefined> {
  try {
    return await readdir(join(root, ...dir.split('/')), { withFileTypes: true })
  } catch (error) {
    // A missing folder declares nothing; any other failure is a folder we couldn't check.
    if ((error as { readonly code?: unknown }).code === 'ENOENT') return undefined
    throw scanFailed(dir, error)
  }
}

/** What a directory entry is, following a symbolic link (or junction) to its target. */
async function kindOf(
  root: string,
  path: string,
  entry: Dirent,
): Promise<'dir' | 'file' | 'other'> {
  if (entry.isDirectory()) return 'dir'
  if (entry.isFile()) return 'file'
  if (!entry.isSymbolicLink()) return 'other'
  try {
    const target = await stat(join(root, ...path.split('/')))
    return target.isDirectory() ? 'dir' : target.isFile() ? 'file' : 'other'
  } catch (error) {
    // A dangling or unreadable link could point at a declaration: fail closed.
    throw scanFailed(path, error)
  }
}

async function scanDir(
  root: string,
  dir: string,
  skip: ReadonlySet<string>,
  depth: number,
  found: TableClash[],
  visited: Set<string>,
): Promise<void> {
  // Linked folders are followed once each (by their real path), so a link loop ends.
  let real: string
  try {
    real = await realpath(join(root, ...dir.split('/')))
  } catch (error) {
    if ((error as { readonly code?: unknown }).code === 'ENOENT') return
    throw scanFailed(dir, error)
  }
  if (visited.has(real)) return
  visited.add(real)
  const entries = await entriesOf(root, dir)
  if (entries === undefined) return
  for (const entry of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
    const path = `${dir}/${entry.name}`
    const kind = await kindOf(root, path, entry)
    if (kind === 'dir') {
      if (entry.name === 'node_modules') continue
      // Deeper than any real migrations folder: refused rather than left unchecked.
      if (depth >= MAX_DEPTH)
        throw new WebhooksInstallError('webhooks.install.scan_failed', {
          path,
          code: 'TOO_DEEP',
        })
      await scanDir(root, path, skip, depth + 1, found, visited)
      continue
    }
    if (kind !== 'file' || !SOURCE_FILE.test(entry.name) || skip.has(path)) continue
    let source: string
    try {
      source = await readFile(join(root, ...path.split('/')), 'utf8')
    } catch (error) {
      throw scanFailed(path, error)
    }
    for (const table of webhookTablesIn(source)) found.push({ table, path })
  }
}

/**
 * Every place the app already declares one of the package's tables, in path order. `ownPaths`
 * are the package's own files (its migration), which are skipped.
 *
 * @throws WebhooksInstallError `webhooks.install.scan_failed` when a folder or file can't be read
 * @example
 * const clashes = await findTableClashes(ctx.projectRoot, [MIGRATION_PATH])
 */
export async function findTableClashes(
  projectRoot: string,
  ownPaths: readonly string[],
): Promise<TableClash[]> {
  const skip = new Set(ownPaths)
  const found: TableClash[] = []
  const visited = new Set<string>()
  for (const dir of TABLE_DECLARATION_DIRS) await scanDir(projectRoot, dir, skip, 0, found, visited)
  return found
}

/**
 * Refuse the install when the app already declares one of the package's tables (fail closed).
 * The message names the first clash, and every other one when there are several.
 *
 * @throws WebhooksInstallError `webhooks.install.table_clash` or `webhooks.install.scan_failed`
 * @example
 * await assertNoTableClash(ctx.projectRoot, [MIGRATION_PATH])
 */
export async function assertNoTableClash(
  projectRoot: string,
  ownPaths: readonly string[],
): Promise<void> {
  const clashes = await findTableClashes(projectRoot, ownPaths)
  const first = clashes[0]
  if (first === undefined) return
  const others = clashes
    .slice(1)
    .map((clash) => `"${clash.table}" in ${clash.path}`)
    .join(', ')
  throw new WebhooksInstallError('webhooks.install.table_clash', {
    table: first.table,
    path: first.path,
    others: others === '' ? '' : ` Also: ${others}.`,
  })
}
