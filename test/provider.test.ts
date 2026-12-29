/**
 * The provider in a real booted Application: bindings, routes on and off, a moved path, boot
 * failures on a bad config, the commands and the schedule (tenancy on and off), the screens and
 * their visibility, the `webhooks()` accessor, and the event bridge without a tenant.
 */
import { PolicyRegistryToken } from '@strutvane/framework'
import {
  MANIFEST_PATH,
  type Permission,
  type PermissionProvider,
} from '@strutvane/framework/contracts'
import { EventBusToken, PermissionProviderToken } from '@strutvane/framework/core'
import { Schedule, type ScheduledTask } from '@strutvane/framework/schedule'
import { describe, expect, it } from 'vitest'
import { DatabaseReceiptStore } from '../src/incoming/receipts.ts'
import { DELIVER_JOB } from '../src/names.ts'
import { may } from '../src/policy.ts'
import { WebhooksServiceProvider } from '../src/provider.ts'
import { deliveriesScreen, endpointsScreen, webhookScreens } from '../src/screens.ts'
import { type WebhookBus, WebhookService } from '../src/service.ts'
import { ReceiptStoreToken, WebhookServiceToken } from '../src/tokens.ts'
import { webhooks } from '../src/webhooks.ts'
import {
  ADMIN,
  actor,
  endpoint,
  HOUR,
  TENANT_A,
  type WebhooksApp,
  webhooksApp,
} from './helpers/app.ts'

type AnyCommand = { name: string; run(ctx: unknown): Promise<{ data: unknown; exitCode?: number }> }

function command(fx: WebhooksApp, name: string): AnyCommand {
  const found = fx.app.commands.find((c) => c.name === name)
  if (found === undefined) throw new Error(`${name} is not registered`)
  return found as unknown as AnyCommand
}

const out = { success: () => undefined, info: () => undefined, warn: () => undefined }

/** The provider's schedule, through the framework's real `Schedule` (so its API is checked). */
function scheduled(fx: WebhooksApp): { name: string; when: string }[] {
  const tasks = scheduledTasks(fx)
  return tasks.map((task) => ({
    name: task.label.replace(/^node strut /, ''),
    when:
      task.expression === '* * * * *'
        ? 'minute'
        : task.expression === '0 0 * * *'
          ? 'daily'
          : task.expression,
  }))
}

function scheduledTasks(fx: WebhooksApp): readonly ScheduledTask[] {
  const schedule = new Schedule({ basePath: '.' })
  for (const definition of fx.app.schedules) definition(schedule, {} as never)
  return schedule.tasks
}

describe('WebhooksServiceProvider', () => {
  it('binds the service and the database receipt store, and the accessor finds them', async () => {
    const fx = await webhooksApp()
    expect(fx.app.make(WebhookServiceToken)).toBeInstanceOf(WebhookService)
    expect(fx.app.make(ReceiptStoreToken)).toBeInstanceOf(DatabaseReceiptStore)
    expect(await fx.inApp(async () => webhooks())).toBe(fx.service())
    expect(DELIVER_JOB).toBe('webhooks.deliver')
    expect(new WebhooksServiceProvider().settings).toBeUndefined()
    expect((await fx.service().catalogue(null)).map((e) => e.name)).toContain('invoice.paid')
  })

  it('works without a config file, and mounts under a configured path', async () => {
    const plain = await webhooksApp({ settings: null })
    expect(
      (await plain.json('GET', '/api/_webhooks/events', { actor: actor('1', ADMIN) })).body['data'],
    ).toEqual([])
    const moved = await webhooksApp({ settings: { path: '/api/_hooks' } })
    expect(
      (await moved.json('GET', '/api/_hooks/endpoints', { actor: actor('1', ADMIN) })).status,
    ).toBe(200)
    expect(
      (await moved.json('GET', '/api/_webhooks/endpoints', { actor: actor('1', ADMIN) })).status,
    ).toBe(404)
  })

  it('serves no admin API with routes: false (the service still works)', async () => {
    const fx = await webhooksApp({ settings: { events: { 'invoice.paid': {} }, routes: false } })
    expect(
      (await fx.json('GET', '/api/_webhooks/endpoints', { actor: actor('1', ADMIN) })).status,
    ).toBe(404)
    await endpoint(fx)
    expect((await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))).deliveries).toBe(1)
  })

  it('fails the boot on a bad config, naming the setting', async () => {
    await expect(webhooksApp({ settings: { evnts: {} } })).rejects.toThrow(/evnts/)
    await expect(webhooksApp({ settings: { delivery: { maxAttempts: 0 } } })).rejects.toThrow(
      /delivery\.maxAttempts/,
    )
  })

  it('registers the commands and schedules retry every minute and prune daily', async () => {
    const fx = await webhooksApp()
    const names = fx.app.commands.map((c) => c.name).filter((name) => name.startsWith('webhooks:'))
    expect(names.sort()).toEqual(['webhooks:prune', 'webhooks:reseal', 'webhooks:retry'])
    expect(scheduled(fx)).toEqual([
      { name: 'webhooks:retry', when: 'minute' },
      { name: 'webhooks:prune', when: 'daily' },
    ])
  })

  it('runs webhooks:retry and webhooks:prune', async () => {
    const fx = await webhooksApp({ settings: { events: { 'invoice.paid': {} }, retentionDays: 1 } })
    await endpoint(fx)
    fx.http.fake({ '*': { status: 500 } })
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }))
    fx.clock.advance(HOUR)
    fx.http.fake({ '*': { status: 200 } })
    expect((await command(fx, 'webhooks:retry').run({ flags: {}, out })).data).toEqual({
      attempted: 1,
      succeeded: 1,
    })
    await fx.inApp(() =>
      fx.app
        .make(ReceiptStoreToken)
        .remember('billing', 'msg_1', fx.clock.now() + 1000, fx.clock.now()),
    )
    fx.clock.advance(48 * HOUR)
    expect((await command(fx, 'webhooks:prune').run({ flags: {}, out })).data).toEqual({
      deliveries: 1,
      payloads: 0,
      receipts: 1,
    })
    await expect(
      command(fx, 'webhooks:retry').run({ flags: { tenant: 'not-a-uuid' }, out }),
    ).rejects.toThrow(/UUID/)
  })

  it('with tenancy on, schedules both and runs them per --tenant', async () => {
    const fx = await webhooksApp({ tenancy: true })
    expect(scheduled(fx)).toEqual([
      { name: 'webhooks:retry', when: 'minute' },
      { name: 'webhooks:prune', when: 'daily' },
    ])
    expect(fx.logger.messages('warn')).toEqual([])
    for (const task of scheduledTasks(fx)) {
      expect(task.oneServer).toBe(true)
      expect(task.overlapMinutes).toBeGreaterThan(0)
    }
    // No tenant has endpoints yet: nothing to visit.
    expect((await command(fx, 'webhooks:prune').run({ flags: {}, out })).data).toEqual({
      deliveries: 0,
      payloads: 0,
      receipts: 0,
    })
    expect((await command(fx, 'webhooks:retry').run({ flags: {}, out })).data).toEqual({
      attempted: 0,
      succeeded: 0,
    })
    await endpoint(fx, {}, TENANT_A)
    fx.http.fake({ '*': { status: 500 } })
    await fx.inApp(() => fx.service().send('invoice.paid', { id: 1 }), TENANT_A)
    fx.clock.advance(HOUR)
    const upper = TENANT_A.toUpperCase()
    expect(
      (await command(fx, 'webhooks:retry').run({ flags: { tenant: [upper] }, out })).data,
    ).toEqual({ attempted: 1, succeeded: 0 })
    expect(
      (await command(fx, 'webhooks:prune').run({ flags: { tenant: TENANT_A }, out })).data,
    ).toEqual({ deliveries: 0, payloads: 0, receipts: 0 })
  })

  it('skips (and logs) a bus event without a tenant in a tenancy app', async () => {
    const fx = await webhooksApp({ tenancy: true })
    await endpoint(fx, {}, TENANT_A)
    const bus = fx.app.make(EventBusToken) as unknown as WebhookBus
    await fx.inApp(() => bus.emit('invoice.paid', { id: 1 }))
    expect(fx.http.recorded()).toHaveLength(0)
    expect(fx.logger.messages('debug')).toContain(
      'webhooks: an event without a tenant was not sent',
    )
    // With { tenantId } it goes to that team.
    await fx.inApp(() => bus.emit('invoice.paid', { id: 2 }, { tenantId: TENANT_A }))
    expect(fx.http.recorded()).toHaveLength(1)
  })
})

describe('screens', () => {
  it('describes the endpoints and deliveries screens against the API', () => {
    const endpoints = endpointsScreen('/api/_webhooks')
    const deliveries = deliveriesScreen('/api/_webhooks')
    expect(endpoints).toMatchObject({ id: 'webhooks', path: '/webhooks' })
    expect(deliveries).toMatchObject({ id: 'webhooks.deliveries', path: '/webhooks/deliveries' })
    expect(JSON.stringify(endpoints)).toContain('/api/_webhooks/endpoints')
    expect(JSON.stringify(deliveries)).toContain('/api/_webhooks/deliveries')
  })

  it('needs the permission and the policy, for the tenant audience with tenancy', async () => {
    const fx = await webhooksApp()
    const policies = () => fx.app.make(PolicyRegistryToken)
    const options = {
      path: '/api/_webhooks',
      uiPath: '/webhooks',
      permission: 'webhooks.view' as Permission,
      policies,
    }
    const tenant = webhookScreens({ ...options, tenancy: true })
    expect(tenant.map((r) => [r.audience, r.permission])).toEqual([
      ['tenant', 'webhooks.view'],
      ['tenant', 'webhooks.view'],
    ])
    const [first] = webhookScreens({ ...options, tenancy: false })
    expect(first?.audience).toBe('any')
    const visible = first?.visible
    if (visible === undefined) throw new Error('no visible check')
    expect(await visible({ actor: actor('1', ADMIN) } as never)).toBe(true)
    expect(await visible({ actor: actor('1', ['member']) } as never)).toBe(false)
    expect(await visible({ actor: null } as never)).toBe(false)
  })

  it('registers under @strutvane/webhooks at uiPath with permissions.view (RFC-0035 §9)', async () => {
    // The app's real screen registry, read back through the manifest the UI loads.
    const granted = new Set<string>()
    const permissions: PermissionProvider = {
      async can(_actor, permission) {
        const allowed = granted.has(permission)
        return { allowed, reason: allowed ? 'allow:test' : 'default-deny' }
      },
      async filterFor() {
        return { op: 'false' } as never
      },
    }
    const boot = (settings: Record<string, unknown>) =>
      webhooksApp({
        settings: { events: { 'invoice.paid': {} }, ...settings },
        before: (app) => app.container.value(PermissionProviderToken, permissions),
      })
    const screens = async (fx: WebhooksApp) => {
      const response = await fx.json('GET', MANIFEST_PATH, { actor: actor('1', ADMIN) })
      return ((response.body['screens'] ?? []) as { id: string; path: string }[]).map(
        (screen) => screen.path,
      )
    }
    const custom = await boot({
      uiPath: '/integrations/hooks',
      permissions: { view: 'integrations.view' },
    })
    granted.add('webhooks.view')
    expect(await screens(custom)).toEqual([])
    granted.add('integrations.view')
    expect(await screens(custom)).toEqual(['/integrations/hooks', '/integrations/hooks/deliveries'])
    // The defaults: /webhooks, needing webhooks.view.
    granted.clear()
    const defaults = await boot({})
    expect(await screens(defaults)).toEqual([])
    granted.add('webhooks.view')
    expect(await screens(defaults)).toEqual(['/webhooks', '/webhooks/deliveries'])
    // No screens without routes (they read the API).
    expect(await screens(await boot({ routes: false }))).toEqual([])
  })

  it('may() allows only a literal true, and denies when the policy is missing or throws', async () => {
    const fx = await webhooksApp()
    const registry = fx.app.make(PolicyRegistryToken)
    expect(await may(registry, 'viewAny', actor('1', ADMIN), {})).toBe(true)
    expect(await may(registry, 'viewAny', actor('1', ['boom']), {})).toBe(false)
    expect(await may(registry, 'viewAny', null, {})).toBe(false)
  })
})
