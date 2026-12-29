/**
 * The migration's shape and the unique indexes races are settled on (RFC-0035 §4, §6.7), on
 * SQLite and on PGlite, read back from the engine itself:
 *
 * - `slot`, both `uuid`s and `series_start` are NOT NULL; `next_due_at` and `payload` are nullable;
 * - the indexes §4 names exist (tenant first), next to the earlier ones;
 * - every unique index has its fixed name, so a race is recognised by code **and** index;
 * - a duplicate on another index (or another error) is never taken for the race being settled,
 *   on real driver errors and on the MySQL / better-sqlite3 shapes.
 */
import { currentTenant, runWithoutTenant, sql, unsafeRaw } from '@strutvane/framework/database'
import { describe, expect, it } from 'vitest'
import { isUniqueViolationOn } from '../src/errors.ts'
import {
  ATTEMPT_NUMBER_INDEX,
  DELIVERY_MESSAGE_INDEX,
  DELIVERY_UUID_INDEX,
  ENDPOINT_SLOT_INDEX,
  ENDPOINT_UUID_INDEX,
  RECEIPT_INDEX,
  TENANT_KEY_INDEX,
} from '../src/names.ts'
import { rowModel } from '../src/orm.ts'
import { WebhookStore } from '../src/store.ts'
import { type EngineName, TENANT_A, type WebhooksApp, webhooksApp } from './helpers/app.ts'

const ENGINES: { engine: EngineName }[] = [{ engine: 'sqlite' }, { engine: 'pglite' }]

interface IndexShape {
  readonly name: string
  readonly unique: boolean
  readonly columns: readonly string[]
}

async function query(fx: WebhooksApp, statement: ReturnType<typeof sql>) {
  const result = await runWithoutTenant('test inspection', () =>
    fx.connection.run(unsafeRaw('test inspection', statement)),
  )
  return result.rows
}

/** Column name → NOT NULL, from the engine's catalogue. */
async function notNull(
  fx: WebhooksApp,
  engine: EngineName,
  table: string,
): Promise<Record<string, boolean>> {
  if (engine === 'sqlite') {
    const rows = await query(fx, sql`SELECT name, "notnull" FROM pragma_table_info(${table})`)
    return Object.fromEntries(
      rows.map((row) => [String(row['name']), Number(row['notnull']) === 1]),
    )
  }
  const rows = await query(
    fx,
    sql`SELECT column_name, is_nullable FROM information_schema.columns WHERE table_name = ${table}`,
  )
  return Object.fromEntries(
    rows.map((row) => [String(row['column_name']), row['is_nullable'] === 'NO']),
  )
}

/** Every index of `table` with its columns in order, from the engine's catalogue. */
async function indexes(fx: WebhooksApp, engine: EngineName, table: string): Promise<IndexShape[]> {
  if (engine === 'sqlite') {
    const list = await query(fx, sql`SELECT name, "unique" FROM pragma_index_list(${table})`)
    const out: IndexShape[] = []
    for (const index of list) {
      const name = String(index['name'])
      const columns = await query(
        fx,
        sql`SELECT name FROM pragma_index_info(${name}) ORDER BY seqno`,
      )
      out.push({
        name,
        unique: Number(index['unique']) === 1,
        columns: columns.map((column) => String(column['name'])),
      })
    }
    return out
  }
  const rows = await query(
    fx,
    sql`SELECT i.relname AS name, ix.indisunique AS uniq, a.attname AS col, array_position(ix.indkey::int2[], a.attnum) AS pos
        FROM pg_class t
        JOIN pg_index ix ON t.oid = ix.indrelid
        JOIN pg_class i ON i.oid = ix.indexrelid
        JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(ix.indkey::int2[])
        WHERE t.relname = ${table}`,
  )
  const byName = new Map<string, { unique: boolean; columns: [number, string][] }>()
  for (const row of rows) {
    const name = String(row['name'])
    const entry = byName.get(name) ?? { unique: row['uniq'] === true, columns: [] }
    entry.columns.push([Number(row['pos']), String(row['col'])])
    byName.set(name, entry)
  }
  return [...byName].map(([name, entry]) => ({
    name,
    unique: entry.unique,
    columns: entry.columns.sort((a, b) => a[0] - b[0]).map(([, column]) => column),
  }))
}

function columnLists(found: readonly IndexShape[]): string[] {
  return found.map((index) => index.columns.join(','))
}

describe.each(ENGINES)('migration shape on $engine', { timeout: 120_000 }, ({ engine }) => {
  it('has the NOT NULL columns, the §4 indexes and the named unique indexes (tenancy)', async () => {
    const fx = await webhooksApp({ engine, tenancy: true })
    const endpoints = await notNull(fx, engine, 'webhook_endpoints')
    expect(endpoints).toMatchObject({ slot: true, uuid: true, secret: true })
    const deliveries = await notNull(fx, engine, 'webhook_deliveries')
    expect(deliveries).toMatchObject({ series_start: true, attempts: true, claimed_until: false })
    expect(await notNull(fx, engine, 'webhook_tenants')).toMatchObject({
      tenant_key: true,
      next_due_at: false,
    })

    const named = (found: readonly IndexShape[], name: string) =>
      found.find((index) => index.name === name)
    const endpointIndexes = await indexes(fx, engine, 'webhook_endpoints')
    expect(named(endpointIndexes, ENDPOINT_SLOT_INDEX.name)).toEqual({
      name: ENDPOINT_SLOT_INDEX.name,
      unique: true,
      columns: ['tenant_id', 'slot'],
    })
    expect(named(endpointIndexes, ENDPOINT_UUID_INDEX.name)).toMatchObject({
      unique: true,
      columns: ['tenant_id', 'uuid'],
    })
    const deliveryIndexes = await indexes(fx, engine, 'webhook_deliveries')
    expect(named(deliveryIndexes, DELIVERY_MESSAGE_INDEX.name)).toMatchObject({
      unique: true,
      columns: ['tenant_id', 'endpoint_id', 'message_id'],
    })
    // The delivery's public id (RFC-0035 §4, §8).
    expect(named(deliveryIndexes, DELIVERY_UUID_INDEX.name)).toMatchObject({
      unique: true,
      columns: ['tenant_id', 'uuid'],
    })
    // The in-flight count and the per-endpoint log (§4), next to the earlier indexes.
    expect(columnLists(deliveryIndexes)).toEqual(
      expect.arrayContaining([
        'tenant_id,status,claimed_until',
        'tenant_id,endpoint_id,id',
        'tenant_id,status,next_attempt_at',
        'tenant_id,endpoint_id',
      ]),
    )
    expect(
      named(await indexes(fx, engine, 'webhook_attempts'), ATTEMPT_NUMBER_INDEX.name),
    ).toMatchObject({
      unique: true,
      columns: ['tenant_id', 'delivery_id', 'attempt'],
    })
    expect(named(await indexes(fx, engine, 'webhook_receipts'), RECEIPT_INDEX.name)).toMatchObject({
      unique: true,
      columns: ['source', 'message_id'],
    })
    const tenantIndexes = await indexes(fx, engine, 'webhook_tenants')
    expect(named(tenantIndexes, TENANT_KEY_INDEX.name)).toMatchObject({
      unique: true,
      columns: ['tenant_key'],
    })
    expect(columnLists(tenantIndexes)).toContain('next_due_at')
  })

  it('has the same indexes without the tenant column when tenancy is off', async () => {
    const fx = await webhooksApp({ engine })
    expect(columnLists(await indexes(fx, engine, 'webhook_deliveries'))).toEqual(
      expect.arrayContaining(['status,claimed_until', 'endpoint_id,id', 'endpoint_id,message_id']),
    )
    expect(
      (await indexes(fx, engine, 'webhook_endpoints')).find(
        (index) => index.name === ENDPOINT_SLOT_INDEX.name,
      ),
    ).toMatchObject({ unique: true, columns: ['slot'] })
  })
})

const endpointRow = (values: Record<string, unknown>) => ({
  uuid: '0193b2a4-c0de-7000-8000-000000000001',
  url: 'https://hooks.example.com/in',
  description: '',
  events: '[]',
  secret: 'sealed',
  consecutive_failures: 0,
  registered_at: 1,
  changed_at: 1,
  slot: 1,
  ...values,
})

async function failure(work: () => Promise<unknown>): Promise<unknown> {
  try {
    await work()
  } catch (error) {
    return error
  }
  throw new Error('expected the write to fail')
}

describe.each(ENGINES)('unique violations on $engine', { timeout: 120_000 }, ({ engine }) => {
  it('are matched by code and index name on real driver errors, never another index', async () => {
    const fx = await webhooksApp({ engine, tenancy: true })
    await fx.inApp(async () => {
      const endpoints = rowModel('webhook_endpoints')
      await endpoints.forceCreate(endpointRow({}))
      // Same slot, another uuid: the slot race.
      const slot = await failure(() =>
        endpoints.forceCreate(endpointRow({ uuid: '0193b2a4-c0de-7000-8000-000000000002' })),
      )
      expect(isUniqueViolationOn(slot, ENDPOINT_SLOT_INDEX, 'tenant_id')).toBe(true)
      expect(isUniqueViolationOn(slot, ENDPOINT_UUID_INDEX, 'tenant_id')).toBe(false)
      expect(isUniqueViolationOn(slot, DELIVERY_MESSAGE_INDEX, 'tenant_id')).toBe(false)
      // Same uuid, a free slot: not the slot race.
      const uuid = await failure(() => endpoints.forceCreate(endpointRow({ slot: 2 })))
      expect(isUniqueViolationOn(uuid, ENDPOINT_SLOT_INDEX, 'tenant_id')).toBe(false)
      expect(isUniqueViolationOn(uuid, ENDPOINT_UUID_INDEX, 'tenant_id')).toBe(true)
      // A NOT NULL violation is no unique violation at all.
      const missing = await failure(() => endpoints.forceCreate(endpointRow({ slot: null })))
      expect(isUniqueViolationOn(missing, ENDPOINT_SLOT_INDEX, 'tenant_id')).toBe(false)
    }, TENANT_A)
    await fx.inApp(async () => {
      const tenants = rowModel('webhook_tenants')
      await tenants.forceCreate({ tenant_key: TENANT_A, registered_at: 1 })
      const duplicate = await failure(() =>
        tenants.forceCreate({ tenant_key: TENANT_A, registered_at: 2 }),
      )
      expect(isUniqueViolationOn(duplicate, TENANT_KEY_INDEX)).toBe(true)
      expect(isUniqueViolationOn(duplicate, RECEIPT_INDEX)).toBe(false)
    })
  })

  it('lets the store settle a slot race and rethrow any other duplicate', async () => {
    const fx = await webhooksApp({ engine, tenancy: true })
    await fx.inApp(async () => {
      const store = new WebhookStore({ tenant: () => currentTenant() })
      const values = {
        uuid: '0193b2a4-c0de-7000-8000-000000000003',
        url: 'https://hooks.example.com/in',
        description: '',
        events: ['invoice.paid'],
        secret: 'sealed',
        slot: 1,
        now: 1,
      }
      expect(await store.insertEndpoint(values)).toMatchObject({ uuid: values.uuid })
      // The slot is taken: "someone else won", look again.
      expect(
        await store.insertEndpoint({ ...values, uuid: '0193b2a4-c0de-7000-8000-000000000004' }),
      ).toBeUndefined()
      // The uuid is taken (a free slot): a real error, never swallowed as a lost race.
      await expect(store.insertEndpoint({ ...values, slot: 2 })).rejects.toMatchObject({
        name: 'UniqueViolationError',
      })
    }, TENANT_A)
  })
})

describe('unique violations in other engines’ shapes', () => {
  const mysql = (key: string) =>
    Object.assign(new Error(`Duplicate entry 'x-1' for key '${key}'`), {
      code: 'ER_DUP_ENTRY',
      errno: 1062,
      sqlMessage: `Duplicate entry 'x-1' for key '${key}'`,
    })

  it('reads MySQL 8 and MariaDB key names, on the error or its cause', () => {
    expect(
      isUniqueViolationOn(
        mysql('webhook_endpoints.webhook_endpoints_slot_unique'),
        ENDPOINT_SLOT_INDEX,
      ),
    ).toBe(true)
    expect(isUniqueViolationOn(mysql('webhook_endpoints_slot_unique'), ENDPOINT_SLOT_INDEX)).toBe(
      true,
    )
    expect(isUniqueViolationOn(mysql('webhook_endpoints.PRIMARY'), ENDPOINT_SLOT_INDEX)).toBe(false)
    const wrapped = new Error('write failed', {
      cause: mysql('webhook_deliveries.webhook_deliveries_message_unique'),
    })
    expect(isUniqueViolationOn(wrapped, DELIVERY_MESSAGE_INDEX)).toBe(true)
    expect(isUniqueViolationOn(wrapped, ENDPOINT_SLOT_INDEX)).toBe(false)
    // errno alone (no code) still counts as the engine's code.
    const errnoOnly = Object.assign(new Error("for key 'webhook_tenants_key_unique'"), {
      errno: 1062,
    })
    expect(isUniqueViolationOn(errnoOnly, TENANT_KEY_INDEX)).toBe(true)
  })

  it('needs the engine code and the index together', () => {
    // The right name without a unique-violation code.
    const noCode = Object.assign(new Error('x'), { constraint: ENDPOINT_SLOT_INDEX.name })
    expect(isUniqueViolationOn(noCode, ENDPOINT_SLOT_INDEX)).toBe(false)
    // The code with another constraint.
    const other = Object.assign(new Error('x'), { code: '23505', constraint: 'posts_title_unique' })
    expect(isUniqueViolationOn(other, ENDPOINT_SLOT_INDEX)).toBe(false)
    // The code with no index named at all.
    expect(
      isUniqueViolationOn(Object.assign(new Error('x'), { code: '23505' }), ENDPOINT_SLOT_INDEX),
    ).toBe(false)
    expect(isUniqueViolationOn('23505', ENDPOINT_SLOT_INDEX)).toBe(false)
    expect(isUniqueViolationOn(null, ENDPOINT_SLOT_INDEX)).toBe(false)
  })

  it('reads SQLite column lists exactly (better-sqlite3 code or node:sqlite errcode)', () => {
    const sqlite = (list: string, fields: Record<string, unknown>) =>
      Object.assign(new Error(`UNIQUE constraint failed: ${list}`), fields)
    const better = { code: 'SQLITE_CONSTRAINT_UNIQUE' }
    const node = { code: 'ERR_SQLITE_ERROR', errcode: 2067 }
    const slot = 'webhook_endpoints.tenant_id, webhook_endpoints.slot'
    expect(isUniqueViolationOn(sqlite(slot, better), ENDPOINT_SLOT_INDEX, 'tenant_id')).toBe(true)
    expect(isUniqueViolationOn(sqlite(slot, node), ENDPOINT_SLOT_INDEX, 'tenant_id')).toBe(true)
    // Without tenancy the list has no tenant column.
    expect(isUniqueViolationOn(sqlite('webhook_endpoints.slot', node), ENDPOINT_SLOT_INDEX)).toBe(
      true,
    )
    // A primary key (extended code 1555) is not a unique index of ours.
    expect(
      isUniqueViolationOn(
        sqlite('webhook_endpoints.slot', { code: 'ERR_SQLITE_ERROR', errcode: 1555 }),
        ENDPOINT_SLOT_INDEX,
      ),
    ).toBe(false)
    // Another table, an extra column, a missing column.
    expect(isUniqueViolationOn(sqlite('posts.slot', node), ENDPOINT_SLOT_INDEX)).toBe(false)
    expect(
      isUniqueViolationOn(
        sqlite('webhook_endpoints.slot, webhook_endpoints.url', node),
        ENDPOINT_SLOT_INDEX,
      ),
    ).toBe(false)
    expect(
      isUniqueViolationOn(sqlite('webhook_deliveries.message_id', node), DELIVERY_MESSAGE_INDEX),
    ).toBe(false)
    // The tenant column is left out only when it is the one named.
    expect(isUniqueViolationOn(sqlite(slot, node), ENDPOINT_SLOT_INDEX)).toBe(false)
  })
})
