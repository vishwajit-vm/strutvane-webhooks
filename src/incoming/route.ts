/**
 * `verifiedWebhook()`: a route handler that verifies an incoming webhook with the source's
 * settings from `config/webhooks.ts` (`incoming.<source>`) and the database replay store, then
 * calls the app's handler.
 *
 * - A replayed message id answers `200 { received: true, duplicate: true }` without calling the
 *   handler: the sender already got it once, and a `4xx` would make it retry forever.
 * - If the handler throws, the id is forgotten again, so the sender's retry is accepted, and the
 *   error goes on to the app's exception handler (a `500`: the sender retries).
 *
 * @module
 */
import type { HttpContext } from '@strutvane/framework'
import { isWebhooksError } from '../errors.ts'
import { json, problemFrom } from '../http/respond.ts'
import { webhooks } from '../webhooks.ts'
import type { VerifiedWebhook } from './verifier.ts'

/**
 * The app's handler for a verified webhook. Return a response, or nothing for
 * `200 { received: true }`.
 *
 * @example
 * const handler: IncomingHandler = async (webhook) => { await recordPayment(webhook.payload) }
 */
export type IncomingHandler = (webhook: VerifiedWebhook, ctx: HttpContext) => unknown

/**
 * A route handler for the incoming source `source` (see the module docs).
 *
 * @example
 * // routes/api.ts
 * router.post('/webhooks/billing', verifiedWebhook('billing', async ({ payload }) => {
 *   await handleBillingEvent(payload)
 * }))
 */
export function verifiedWebhook(
  source: string,
  handler: IncomingHandler,
): (ctx: HttpContext) => Promise<Response> {
  return async (ctx) => {
    const verifier = webhooks().verifier(source)
    let webhook: VerifiedWebhook
    try {
      webhook = await verifier.verify(ctx.request)
    } catch (error) {
      if (isWebhooksError(error) && error.code === 'webhooks_replayed')
        return json(200, { received: true, duplicate: true })
      if (isWebhooksError(error)) return problemFrom(error)
      throw error
    }
    try {
      const response = await handler(webhook, ctx)
      return response instanceof Response ? response : json(200, { received: true })
    } catch (error) {
      await verifier.forget(webhook.id).catch(() => undefined)
      throw error
    }
  }
}
