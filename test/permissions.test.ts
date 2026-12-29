/**
 * Per-event permissions (RFC-0035 §3 `permission`, §8 issue `event_not_permitted`), through the
 * real HTTP kernel:
 *
 * - subscribing an endpoint to an event that names a permission (create, or a PATCH that adds
 *   it) needs `PermissionProvider.can(actor, permission)`; an event the endpoint already had is
 *   not checked again;
 * - `GET /events` lists only the events the actor may subscribe to;
 * - without a `PermissionProvider`, such an event can't be subscribed to (fail closed), and a
 *   provider that throws denies.
 */
import type { Actor, Decision, PermissionProvider } from '@strutvane/framework/contracts'
import { PermissionProviderToken } from '@strutvane/framework/core'
import { describe, expect, it } from 'vitest'
import { resolveSettings } from '../src/settings.ts'
import { ADMIN, actor, HOOK_URL, publicIdOf, type WebhooksApp, webhooksApp } from './helpers/app.ts'

const BASE = '/api/_webhooks'
const admin = actor('1', ADMIN)
const exporter = actor('2', [...ADMIN, 'exporter'])

const SETTINGS = {
  events: {
    'invoice.paid': { description: 'An invoice was paid' },
    'invoice.exported': { description: 'An invoice export', permission: 'invoices.export' },
    'payroll.run': { description: 'Payroll ran', permission: 'payroll.view' },
  },
}

/** A provider that grants `invoices.export` to the `exporter` role only (and records each ask). */
function exportProvider(asked: string[] = []): PermissionProvider {
  const decide = (allowed: boolean): Decision => ({
    allowed,
    reason: allowed ? 'allow:role=exporter' : 'default-deny',
  })
  return {
    async can(who: Actor | null, permission: string): Promise<Decision> {
      asked.push(permission)
      if (permission === 'payroll.view') throw new Error('provider bug')
      return decide(permission === 'invoices.export' && (who?.roles ?? []).includes('exporter'))
    },
    async filterFor() {
      return { op: 'false' } as never
    },
  }
}

async function app(provider?: PermissionProvider): Promise<WebhooksApp> {
  return webhooksApp({
    settings: SETTINGS,
    before: (a) => {
      if (provider !== undefined) a.container.value(PermissionProviderToken, provider)
    },
  })
}

function names(body: Record<string, unknown>): string[] {
  return (body['data'] as { name: string }[]).map((event) => event.name)
}

describe('per-event permissions', () => {
  it('lists only the events the actor may subscribe to, never the permission names', async () => {
    const asked: string[] = []
    const fx = await app(exportProvider(asked))
    const plain = await fx.json('GET', `${BASE}/events`, { actor: admin })
    expect(names(plain.body)).toEqual(['invoice.paid'])
    // One question per permission per request; a provider that throws denies (and is logged).
    expect(asked.sort()).toEqual(['invoices.export', 'payroll.view'])
    expect(fx.logger.messages('warn')).toContain('webhooks: a permission check failed (denied)')
    const allowed = await fx.json('GET', `${BASE}/events`, { actor: exporter })
    expect(names(allowed.body)).toEqual(['invoice.paid', 'invoice.exported'])
    expect(JSON.stringify(allowed.body)).not.toContain('invoices.export')
  })

  it('refuses to create a subscription without the permission, with event_not_permitted', async () => {
    const fx = await app(exportProvider())
    const refused = await fx.json('POST', `${BASE}/endpoints`, {
      actor: admin,
      body: { url: HOOK_URL, events: ['invoice.paid', 'invoice.exported', 'payroll.run'] },
    })
    expect(refused.status).toBe(422)
    expect(refused.body['code']).toBe('webhooks_validation_failed')
    expect(refused.body['issues']).toEqual([
      expect.objectContaining({ path: ['events', 1], code: 'event_not_permitted' }),
      expect.objectContaining({ path: ['events', 2], code: 'event_not_permitted' }),
    ])
    expect(await fx.rows('webhook_endpoints')).toHaveLength(0)
    const created = await fx.json('POST', `${BASE}/endpoints`, {
      actor: exporter,
      body: { url: HOOK_URL, events: ['invoice.paid', 'invoice.exported'] },
    })
    expect(created.status).toBe(201)
  })

  it('checks only the events a PATCH adds', async () => {
    const fx = await app(exportProvider())
    await fx.json('POST', `${BASE}/endpoints`, {
      actor: exporter,
      body: { url: HOOK_URL, events: ['invoice.exported'] },
    })
    // Kept events are not asked again: a member without the permission may still edit the rest.
    const kept = await fx.json(
      'PATCH',
      `${BASE}/endpoints/${await publicIdOf(fx, 'webhook_endpoints', 1)}`,
      {
        actor: admin,
        body: { events: ['invoice.exported', 'invoice.paid'], description: 'Edited' },
      },
    )
    expect(kept.status).toBe(200)
    // Adding a permissioned event the actor may not subscribe to is refused.
    await fx.json('PATCH', `${BASE}/endpoints/${await publicIdOf(fx, 'webhook_endpoints', 1)}`, {
      actor: exporter,
      body: { events: ['invoice.paid'] },
    })
    const added = await fx.json(
      'PATCH',
      `${BASE}/endpoints/${await publicIdOf(fx, 'webhook_endpoints', 1)}`,
      {
        actor: admin,
        body: { events: ['invoice.paid', 'invoice.exported'] },
      },
    )
    expect(added.status).toBe(422)
    expect(added.body['issues']).toEqual([
      expect.objectContaining({ path: ['events', 1], code: 'event_not_permitted' }),
    ])
    const shown = await fx.json(
      'GET',
      `${BASE}/endpoints/${await publicIdOf(fx, 'webhook_endpoints', 1)}`,
      { actor: admin },
    )
    expect((shown.body['data'] as { events: string[] }).events).toEqual(['invoice.paid'])
  })

  it('without a PermissionProvider, an event that names a permission is closed to everyone', async () => {
    const fx = await app()
    expect(names((await fx.json('GET', `${BASE}/events`, { actor: exporter })).body)).toEqual([
      'invoice.paid',
    ])
    const refused = await fx.json('POST', `${BASE}/endpoints`, {
      actor: exporter,
      body: { url: HOOK_URL, events: ['invoice.exported'] },
    })
    expect(refused.status).toBe(422)
    expect(refused.body['issues']).toEqual([
      expect.objectContaining({ path: ['events', 0], code: 'event_not_permitted' }),
    ])
    // Events without a permission need no provider.
    const plain = await fx.json('POST', `${BASE}/endpoints`, {
      actor: admin,
      body: { url: HOOK_URL, events: ['invoice.paid'] },
    })
    expect(plain.status).toBe(201)
  })

  it('asks the policy first: a denied create is a 403, whatever the permissions', async () => {
    const fx = await app(exportProvider())
    const denied = await fx.json('POST', `${BASE}/endpoints`, {
      actor: actor('9', ['exporter']),
      body: { url: HOOK_URL, events: ['invoice.exported'] },
    })
    expect(denied.status).toBe(403)
  })
})

describe('permission settings', () => {
  it('accepts permission names and the tenant source, and refuses anything else', () => {
    const settings = resolveSettings({
      events: {
        'invoice.exported': { permission: 'invoices.export', tenant: 'context' },
        'post.created': {},
      },
    })
    expect(settings.events['invoice.exported']).toMatchObject({
      permission: 'invoices.export',
      tenant: 'context',
    })
    expect(settings.events['post.created']).toMatchObject({
      permission: undefined,
      tenant: 'event',
    })
    for (const permission of ['*', 'export', 'a..b', 'a.b c', 7, `a.${'b'.repeat(130)}`])
      expect(() => resolveSettings({ events: { 'invoice.exported': { permission } } })).toThrow(
        expect.objectContaining({ code: 'webhooks_invalid_config' }),
      )
    expect(() => resolveSettings({ events: { 'invoice.paid': { tenant: 'request' } } })).toThrow(
      /events\.invoice\.paid\.tenant/,
    )
  })
})
