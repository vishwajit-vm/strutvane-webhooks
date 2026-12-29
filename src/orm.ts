/**
 * The one bridge from the framework's ORM to the narrow shapes this package uses, plus the helper
 * for its few direct statements.
 *
 * **Why a bridge?** `Model(table)` is typed against the app's generated `TableRegistry`, which a
 * package can't see (and must not augment). So the package calls `Model` through this one audited
 * cast and describes only the members it calls (RFC-0035 §11 gap 8). At runtime it is the real
 * ORM: tenant scope, row-level security on PostgreSQL, the connection of the current app.
 *
 * **Why direct statements?** State changes must be conditional and atomic (`UPDATE … WHERE id = ?
 * AND status = ?`): a redelivered job, the retry sweep and a second worker must never send the
 * same attempt twice, and the ORM on 0.5.8 has no conditional bulk update (gap 2). Those
 * statements are built with the framework's `sql` tag (identifiers through `sql.id`, values bound),
 * marked with `unsafeRaw` and a reason, name their tenant explicitly and run with the tenant set
 * for the transaction, so PostgreSQL's row-level security sees it (ADR-0007): see
 * {@link tenantCondition}. Reads and inserts go through the ORM.
 *
 * @module
 */
import {
  type Connection,
  Model,
  type QueryResult,
  type SqlFragment,
  sql,
  unsafeRaw,
} from '@strutvane/framework/database'

/** A row as a model instance: its columns as properties. */
export type ModelRow = Readonly<Record<string, unknown>>

/**
 * The query-builder members this package uses.
 *
 * @example
 * await Deliveries.query().where('status', 'pending').orderBy('id', 'desc').limit(50).get()
 */
export interface RowQuery {
  where(column: string, value: unknown): RowQuery
  where(column: string, operator: '<' | '<=' | '>' | '>=' | '=' | '!=', value: unknown): RowQuery
  whereIn(column: string, values: readonly unknown[]): RowQuery
  whereNull(column: string): RowQuery
  whereNotNull(column: string): RowQuery
  orderBy(column: string, direction: 'asc' | 'desc'): RowQuery
  limit(count: number): RowQuery
  get(): Promise<ModelRow[]>
  first(): Promise<ModelRow | undefined>
  count(): Promise<number>
}

/**
 * The model-class members this package uses.
 *
 * @example
 * await Endpoints.forceCreate({ url: 'https://hooks.example.com/in' })
 */
export interface RowModel {
  readonly table: string
  query(): RowQuery
  forceCreate(input: Readonly<Record<string, unknown>>): Promise<ModelRow>
  transaction<T>(work: () => Promise<T>): Promise<T>
  /** The connection the model uses right now (the current app's). */
  connection(): Connection
  /** The table's facts from the app's schema snapshot (`tenant` marks the tenant column). */
  info(): { readonly columns: ReadonlyMap<string, { readonly tenant?: true }> }
}

type UntypedModel = (table: string, options?: Readonly<Record<string, unknown>>) => RowModel

/**
 * A model class for `table` (the real ORM `Model`), described by {@link RowModel}.
 *
 * @example
 * const Endpoints = rowModel('webhook_endpoints')
 */
export function rowModel(table: string): RowModel {
  return (Model as unknown as UntypedModel)(table)
}

/**
 * Is `table` in the app's schema snapshot (its migration has run)?
 *
 * @example
 * hasTable(rowModel('webhook_endpoints')) // false before node strut migrate
 */
export function hasTable(model: RowModel): boolean {
  try {
    model.info()
    return true
  } catch {
    return false
  }
}

/**
 * The table's tenant column (`t.tenant()`), from the app's schema snapshot: the same source the
 * ORM's tenant scope uses (its own helper is internal on 0.5.8, RFC-0035 §11 gap 3).
 *
 * @example
 * tenantColumnOf(rowModel('webhook_endpoints')) // 'tenant_id' in a tenancy app
 */
export function tenantColumnOf(model: RowModel): string | undefined {
  for (const [name, column] of model.info().columns) if (column.tenant === true) return name
  return undefined
}

/**
 * The tenant condition of a direct statement on `model`'s table: `tenant_col = ? AND ` and the
 * tenant set for the transaction, or nothing when the table has no tenant column. A tenant column
 * and no active tenant fails closed with the ORM's error shape.
 *
 * @example
 * const tenant = tenantCondition(model, currentTenant())
 * await runStatement(model, 'reason', sql`DELETE FROM t WHERE ${tenant.where}id = ${1}`, tenant.options)
 */
export function tenantCondition(
  model: RowModel,
  tenant: string | undefined,
): { readonly where: SqlFragment; readonly options: { readonly tenantId?: string } } {
  const column = tenantColumnOf(model)
  if (column === undefined)
    return { where: sql``, options: tenant === undefined ? {} : { tenantId: tenant } }
  if (tenant === undefined)
    throw Object.assign(new Error(`A tenant is required for the ${model.table} table.`), {
      name: 'TenantRequiredError',
      code: 'tenant_required',
    })
  return { where: sql`${sql.id(column)} = ${tenant} AND `, options: { tenantId: tenant } }
}

/**
 * Run one direct statement on `model`'s connection, marked with `reason` (the framework's audit of
 * raw SQL).
 *
 * @example
 * await runStatement(model, 'webhooks: claim a delivery', statement, tenant.options)
 */
export function runStatement(
  model: RowModel,
  reason: string,
  statement: SqlFragment,
  options: { readonly tenantId?: string },
): Promise<QueryResult> {
  return model.connection().run(unsafeRaw(reason, statement), options)
}

/**
 * A nullable text column as `string | undefined`.
 *
 * @example
 * textValue(null) // undefined
 */
export function textValue(value: unknown): string | undefined {
  return value === null || value === undefined ? undefined : String(value)
}

/**
 * A nullable integer column (epoch ms, ids, counts) as `number | undefined`; engines return
 * `bigint` or text for `BIGINT`.
 *
 * @example
 * numberValue('1765620000000') // 1765620000000
 */
export function numberValue(value: unknown): number | undefined {
  if (value === null || value === undefined) return undefined
  const n = Number(value)
  return Number.isFinite(n) ? n : undefined
}
