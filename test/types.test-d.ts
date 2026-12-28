/**
 * Type-level tests: misuse of the public API fails to compile.
 */
import { describe, expectTypeOf, it } from 'vitest'
import { WebhooksError, type WebhooksErrorCode } from '../src/errors.ts'
import type { IncomingHandler } from '../src/incoming/route.ts'
import { createWebhookVerifier, type VerifiedWebhook } from '../src/incoming/verifier.ts'
import type { DisableReason } from '../src/retry.ts'
import type {
  EndpointView,
  EndpointWithSecret,
  SendResult,
  WebhookService,
} from '../src/service.ts'
import type { DeliveryStatus } from '../src/store.ts'

declare const service: WebhookService

describe('public types', () => {
  it('statuses, reasons and codes are closed unions', () => {
    expectTypeOf<DeliveryStatus>().toEqualTypeOf<
      'pending' | 'sending' | 'succeeded' | 'failed' | 'cancelled'
    >()
    expectTypeOf<DisableReason>().toEqualTypeOf<
      'failures' | 'gone' | 'address_blocked' | 'secret_unreadable' | 'manual'
    >()
    // @ts-expect-error: not a status
    const status: DeliveryStatus = 'done'
    expectTypeOf(status).not.toBeAny()
    // @ts-expect-error: not an error code
    const bad = new WebhooksError('webhooks_whatever')
    expectTypeOf(bad.code).toEqualTypeOf<WebhooksErrorCode>()
  })

  it('an endpoint view never has a secret; creating one returns it once', () => {
    expectTypeOf<EndpointView>().not.toHaveProperty('secret')
    expectTypeOf<EndpointWithSecret>().toHaveProperty('secret').toEqualTypeOf<string>()
    expectTypeOf<EndpointView['enabled']>().toEqualTypeOf<boolean>()
  })

  it('send takes an event name and data, and options with only id and occurredAt', () => {
    expectTypeOf(service.send('invoice.paid', { id: 1 })).resolves.toEqualTypeOf<SendResult>()
    // @ts-expect-error: the event name is a string
    void service.send(42, {})
    // @ts-expect-error: no such option
    void service.send('invoice.paid', {}, { tenant: 'x' })
  })

  it('the verifier needs secrets, and a verified payload is unknown until validated', () => {
    // @ts-expect-error: secrets are required
    createWebhookVerifier({})
    // @ts-expect-error: a list of secrets, not one
    createWebhookVerifier({ secrets: 'whsec_x' })
    expectTypeOf<VerifiedWebhook['payload']>().toBeUnknown()
    expectTypeOf<VerifiedWebhook['raw']>().toEqualTypeOf<string>()
    const handler: IncomingHandler = async (webhook) => {
      // @ts-expect-error: payload is unknown, so it must be narrowed first
      void webhook.payload.type
    }
    expectTypeOf(handler).toBeFunction()
  })
})
