/**
 * Authorization: the app's `WebhookEndpoint` policy decides who manages webhooks, deny by default.
 *
 * The installer writes `app/policies/webhook-endpoint.policy.ts`, which allows nobody until the
 * app says who. Only a literal `true` allows: a missing policy, a missing ability, any other value
 * or a throw denies (ADR-0008, two-valued).
 *
 * Abilities: `viewAny` (the catalogue, lists, details), `create`, `update` (change, rotate the
 * secret, ping, retry a delivery), `delete`.
 *
 * @module
 */
import type { AuthUser, PolicyRegistry } from '@strutvane/framework'

/** The policy target name. */
export const POLICY_TARGET = 'WebhookEndpoint'

/** The abilities checked. */
export type WebhookAbility = 'viewAny' | 'create' | 'update' | 'delete'

/**
 * May `user` do `ability` (on `record`, an endpoint view, when there is one)?
 *
 * @example
 * if (!(await may(registry, 'create', user, {}))) return problem('webhooks_forbidden')
 */
export async function may(
  registry: PolicyRegistry,
  ability: WebhookAbility,
  user: AuthUser | null,
  record: object,
): Promise<boolean> {
  try {
    return (await registry.allows({ name: POLICY_TARGET }, ability, user, record)) === true
  } catch {
    return false
  }
}
