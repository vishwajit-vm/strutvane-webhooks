/**
 * The container tokens this package provides.
 *
 * @module
 */
import type { HttpClient } from '@strutvane/framework'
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
 * The HTTP client deliveries go through. **Not** the app's `HttpClientToken`: the app's client
 * may allow internal hosts for its own integrations, and an allow list there would let every
 * team's endpoints reach them. By default the provider uses a client of its own with the
 * framework's SSRF guard and only `endpoints.allow` from `config/webhooks.ts`. Bind one here
 * (for example a faked client in tests) to replace it.
 *
 * @example
 * app.container.value(WebhookHttpClientToken, new HttpClient().fake({ '*': { status: 204 } }))
 */
export const WebhookHttpClientToken: Token<HttpClient> =
  token<HttpClient>('strutvane.webhooks.http')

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
