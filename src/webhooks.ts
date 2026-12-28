/**
 * `webhooks()`: the current app's {@link WebhookService}, for app code.
 *
 * @module
 */
import { app } from '@strutvane/framework'
import { WebhooksError } from './errors.ts'
import type { WebhookService } from './service.ts'
import { WebhookServiceToken } from './tokens.ts'

/**
 * The current app's webhook service.
 *
 * @throws WebhooksError `webhooks_not_installed` when the provider isn't listed
 * @example
 * await webhooks().send('invoice.paid', { id: invoice.id })
 */
export function webhooks(): WebhookService {
  const container = app().container
  if (!container.has(WebhookServiceToken)) throw new WebhooksError('webhooks_not_installed')
  return container.make(WebhookServiceToken)
}
