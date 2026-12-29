/**
 * `@strutvane/webhooks`: signed outgoing webhooks (Standard Webhooks 1.0.0) and verification of
 * incoming ones. The provider is `@strutvane/webhooks/provider`; the installer
 * `@strutvane/webhooks/installer`. Design: hub RFC-0035.
 *
 * @module
 */
export { type CommandOptions, type Runner, webhookCommands } from './commands.ts'
export {
  configError,
  errorFields,
  ISSUE_MESSAGES,
  invalid,
  issue,
  isTenantRequired,
  isUniqueViolation,
  isUniqueViolationOn,
  isWebhooksError,
  MAX_ISSUES,
  PROBLEMS,
  WebhooksError,
  type WebhooksErrorCode,
  type WebhooksProblem,
} from './errors.ts'
export { createHandlers, type HandlerOptions, type WebhookHandlers } from './http/handlers.ts'
export {
  DEFAULT_PAGE_SIZE,
  type DeliveriesQuery,
  type EndpointsQuery,
  MAX_PAGE_SIZE,
  parseDeliveriesQuery,
  parseEndpointsQuery,
  parseNoQuery,
} from './http/query.ts'
export { BASE_HEADERS, json, problem, problemFrom } from './http/respond.ts'
export {
  DatabaseReceiptStore,
  MemoryReceiptStore,
  type ReceiptStore,
} from './incoming/receipts.ts'
export { type IncomingHandler, verifiedWebhook } from './incoming/route.ts'
export {
  createWebhookVerifier,
  DEFAULT_MAX_BYTES,
  DEFAULT_TOLERANCE_SECONDS,
  parseJson,
  readCapped,
  type VerifiedWebhook,
  type VerifierOptions,
  type WebhookVerifier,
} from './incoming/verifier.ts'
export {
  checkCreate,
  checkRotate,
  checkUpdate,
  type EndpointDraft,
  type EndpointPatch,
  MAX_DESCRIPTION,
  MAX_SUBSCRIPTIONS,
  type RotateRequest,
  unknownMembers,
} from './input.ts'
export { WEBHOOKS_MESSAGES, WEBHOOKS_MESSAGES_EN } from './messages.ts'
export {
  ATTEMPT_NUMBER_INDEX,
  ATTEMPTS_TABLE,
  DELIVER_JOB,
  DELIVERIES_TABLE,
  DELIVERY_MESSAGE_INDEX,
  ENDPOINT_DISABLED_EVENT,
  ENDPOINT_SLOT_INDEX,
  ENDPOINT_UUID_INDEX,
  ENDPOINTS_TABLE,
  EVENT_NAME,
  isEventName,
  isOwnEvent,
  MAX_EVENT_NAME,
  MESSAGE_ID,
  messageIdFor,
  PING_EVENT,
  RECEIPT_INDEX,
  RECEIPTS_TABLE,
  SOURCE_NAME,
  TENANT_KEY_INDEX,
  TENANTS_TABLE,
  type UniqueIndex,
} from './names.ts'
export { buildBody, dataFor, isModelPayload, MAX_DEPTH } from './payload.ts'
export { may, POLICY_TARGET, type WebhookAbility } from './policy.ts'
export {
  type AttemptError,
  type AttemptVerdict,
  type DisableReason,
  MAX_RETRY_AFTER_SECONDS,
  nextDelaySeconds,
  parseRetryAfter,
  verdictForError,
  verdictForStatus,
} from './retry.ts'
export {
  DELIVERIES_SCREEN_ID,
  deliveriesScreen,
  ENDPOINTS_SCREEN_ID,
  endpointsScreen,
  WEBHOOKS_PACKAGE,
  type WebhookScreensOptions,
  webhookScreens,
} from './screens.ts'
export { SECRET_PURPOSE, SecretBox, secretPurpose } from './secrets.ts'
export {
  type AttemptLimits,
  type AttemptRequest,
  type AttemptResult,
  attemptHeaders,
  sendAttempt,
  USER_AGENT,
} from './sender.ts'
export {
  type AttemptView,
  type AuditAction,
  CLAIM_GRACE_MS,
  type DeliveryDetail,
  type DeliveryJobs,
  type DeliveryView,
  deliveryView,
  type EndpointView,
  type EndpointWithSecret,
  endpointView,
  MAX_ATTEMPTS_LISTED,
  RESEAL_PAGE,
  type ResealResult,
  type RotateOptions,
  type SendResult,
  SWEEP_LIMIT,
  type SweepResult,
  type WebhookBus,
  WebhookService,
  type WebhookServiceOptions,
} from './service.ts'
export {
  CONFIG_KEY,
  DEFAULT_BACKOFF,
  DEFAULT_PATH,
  DEFAULT_PAYLOAD_RETENTION_DAYS,
  DEFAULT_UI_PATH,
  DEFAULT_VIEW_PERMISSION,
  type EventSettings,
  type IncomingSettings,
  incomingSecrets,
  isPlainObject,
  MAX_EVENTS,
  resolveSettings,
  type WebhooksSettings,
} from './settings.ts'
export {
  generateSecret,
  isSecret,
  MAX_SECRET_BYTES,
  MAX_SIGNATURE_HEADER,
  MAX_SIGNATURES,
  MIN_SECRET_BYTES,
  parseSignatures,
  SECRET_BYTES,
  SECRET_PREFIX,
  secretKey,
  sign,
  signatureHeader,
  verifySignature,
} from './signature.ts'
export {
  type AttemptOutcome,
  DELIVERY_STATUSES,
  type DeliveryResult,
  type DeliveryStatus,
  type EndpointChanges,
  idNumber,
  type Page,
  type PruneResult,
  type StoredAttempt,
  type StoredDelivery,
  type StoredEndpoint,
  WebhookStore,
} from './store.ts'
export { ReceiptStoreToken, WebhookHttpClientToken, WebhookServiceToken } from './tokens.ts'
export {
  displayUrl,
  isInternalName,
  isIpLiteral,
  MAX_URL_LENGTH,
  type UrlRules,
  urlIssues,
} from './url.ts'
export { webhooks } from './webhooks.ts'
