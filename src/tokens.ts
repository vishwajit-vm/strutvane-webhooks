/**
 * The container tokens this package provides.
 *
 * @module
 */
import { type Token, token } from '@strutvane/framework/core'
import type { ReceiptStore } from './incoming/receipts.ts'
import type { WebhookService } from './service.ts'

/**
 * The webhook service.
 *
 * @example
 * await app.make(WebhookServiceToken).send('invoice.paid', { id: 7 })
 */
export const WebhookServiceToken: Token<WebhookService> = token<WebhookService>(
  'strutvane.webhooks.service',
)

/**
 * The replay store `verifiedWebhook()` uses. Bound to the database store by default; bind your
 * own in a provider's `register()` (for example one backed by Redis) to replace it.
 *
 * @example
 * app.container.value(ReceiptStoreToken, new MemoryReceiptStore())
 */
export const ReceiptStoreToken: Token<ReceiptStore> = token<ReceiptStore>(
  'strutvane.webhooks.receipts',
)
