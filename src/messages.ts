/**
 * The labels of the admin screens (RFC-0016 screens carry catalog keys, never text). The provider
 * registers {@link WEBHOOKS_MESSAGES_EN} with `app.addMessages(…)`; an app overrides any key in its
 * own `lang/<locale>/` files.
 *
 * @module
 */
import { defineMessages, type MessageCatalog } from '@strutvane/framework/core'

/**
 * The English labels.
 *
 * @example
 * WEBHOOKS_MESSAGES['webhooks.screen.title'] // 'Webhooks'
 */
export const WEBHOOKS_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  'webhooks.screen.title': 'Webhooks',
  'webhooks.screen.description': 'Endpoints that receive signed webhooks for your team’s events.',
  'webhooks.screen.group': 'Integrations',
  'webhooks.deliveries.title': 'Webhook deliveries',
  'webhooks.deliveries.description': 'Every message sent to your endpoints, with each attempt.',
  'webhooks.column.created': 'Created',
  'webhooks.column.url': 'URL',
  'webhooks.column.description': 'Description',
  'webhooks.column.enabled': 'Enabled',
  'webhooks.column.disabled_reason': 'Disabled because',
  'webhooks.column.failures': 'Failures in a row',
  'webhooks.column.event': 'Event',
  'webhooks.column.status': 'Status',
  'webhooks.column.attempts': 'Attempts',
  'webhooks.column.last_status': 'Last HTTP status',
  'webhooks.column.endpoint': 'Endpoint',
  'webhooks.field.id': 'Id',
  'webhooks.field.events': 'Events',
  'webhooks.field.last_success': 'Last success',
  'webhooks.field.last_failure': 'Last failure',
  'webhooks.field.previous_secret_until': 'Old secret also sent until',
  'webhooks.field.message_id': 'Message id',
  'webhooks.field.next_attempt': 'Next attempt',
  'webhooks.field.last_error': 'Last error',
  'webhooks.field.finished': 'Finished',
  'webhooks.field.payload': 'Payload',
  'webhooks.field.attempt_log': 'Attempts',
  'webhooks.filter.status': 'Status',
  'webhooks.filter.endpoint': 'Endpoint id',
  'webhooks.filter.event': 'Event',
  'webhooks.status.pending': 'Pending',
  'webhooks.status.sending': 'Sending',
  'webhooks.status.succeeded': 'Succeeded',
  'webhooks.status.failed': 'Failed',
  'webhooks.status.cancelled': 'Cancelled',
  'webhooks.tab.all': 'All',
  'webhooks.tab.failed': 'Failed',
  'webhooks.tab.pending': 'Pending',
  'webhooks.link.deliveries': 'Deliveries',
})

/**
 * The catalog in the framework's form.
 *
 * @example
 * app.addMessages(WEBHOOKS_MESSAGES_EN)
 */
export const WEBHOOKS_MESSAGES_EN: MessageCatalog = defineMessages('en', { ...WEBHOOKS_MESSAGES })
