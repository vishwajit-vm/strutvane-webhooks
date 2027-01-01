/**
 * The delivery client and the rules every attempt obeys (RFC-0035 §6.1 step 3, §8, §13).
 *
 * The package's own client is the framework's `HttpClient` built with the webhook settings:
 * `endpoints.allow` only (never the app's `HttpClientToken` and its allow list),
 * `delivery.timeoutMs`, `delivery.maxResponseBytes`, no redirects, and the package's c-ares
 * resolver ({@link createDnsResolver}) wrapped by {@link guardResolver}, which refuses the extra
 * cloud host addresses and the app's own literal address in DNS answers.
 *
 * {@link checkTarget} runs before every attempt, on the package's client and on one the app bound
 * to `WebhookHttpClientToken` alike: the port must be in `endpoints.ports` (the client has no
 * port option, gap 15), and the host must not be the app's own, a single-label or internal name,
 * or one of the extra refused addresses written as a literal (embedded IPv6 forms included).
 *
 * **What is never relaxed:** the framework's client verifies TLS certificates with Node's
 * defaults (it sets no `rejectUnauthorized` and pins the checked address while keeping the host
 * name for SNI and the certificate check), and it ignores proxy environment variables (`agent:
 * false`: a fresh agent per request, so even `NODE_USE_ENV_PROXY` has no effect). The only
 * process-wide switch that relaxes TLS is `NODE_TLS_REJECT_UNAUTHORIZED=0`; the provider warns at
 * boot when it is set.
 *
 * @module
 */
import { HttpClient } from '@strutvane/framework'
import { AddressRules, normalizeHost } from './address.ts'
import { createDnsResolver, dnsTimeoutMs, type HostResolver } from './resolver.ts'
import type { AttemptError } from './retry.ts'
import { effectivePort, isInternalName, isIpLiteral, listedInternalName } from './url.ts'

/**
 * Thrown by {@link guardResolver} when a DNS answer is refused. The framework's client reports a
 * resolver error as `dns_failed` with this as its `cause`; the sender turns it into
 * `ssrf_blocked`, so the endpoint is disabled like for any other blocked address.
 *
 * @example
 * error.cause instanceof RefusedAddressError // the answer was refused, not the lookup
 */
export class RefusedAddressError extends Error {
  readonly code = 'address_refused'
  constructor() {
    super('The host resolves to an address webhooks never connect to.')
    this.name = 'RefusedAddressError'
  }
}

/**
 * The delivery rules the provider passes on (from `config/webhooks.ts` and `APP_URL`).
 *
 * @example
 * const rules: DeliveryRules = { ports: [443], allow: [], appHost: 'app.example.com' }
 */
export interface DeliveryRules {
  /** `endpoints.ports`. */
  readonly ports: readonly number[]
  /** `endpoints.allow`. */
  readonly allow: readonly string[]
  /** The host of `APP_URL` (lower case, no trailing dot), or `undefined`. */
  readonly appHost?: string | undefined
  /** `endpoints.allowHttp`; absent means `false` (fail closed). */
  readonly allowHttp?: boolean
  /** `endpoints.allowIpLiterals`; absent means `false` (fail closed). */
  readonly allowIpLiterals?: boolean
}

/**
 * Wrap a resolver so its answers are checked against the package's extra refusals (the extra
 * cloud host addresses and the app's own literal address, embedded IPv6 forms included). Any
 * refused answer blocks the name, as in the framework: the OS could pick it on another
 * connection. A host listed in `endpoints.allow` is not checked.
 *
 * @example
 * const resolver = guardResolver(createDnsResolver({ timeoutMs: 5_000 }), { allow: [] })
 */
export function guardResolver(
  inner: HostResolver,
  rules: Pick<DeliveryRules, 'allow' | 'appHost'>,
): HostResolver {
  const addresses = new AddressRules(rules)
  return async (hostname, signal) => {
    // Framework 0.7 passes the request deadline's signal; 0.5/0.6 pass none.
    const answers = await inner(hostname, signal)
    if (addresses.hostAllowed(hostname)) return answers
    for (const answer of answers)
      if (typeof answer === 'string' && addresses.refusesAddress(answer))
        throw new RefusedAddressError()
    return answers
  }
}

/**
 * Options for {@link createDeliveryClient}.
 *
 * @example
 * const options: DeliveryClientOptions = { ports: [443], allow: [], timeoutMs: 15_000, maxResponseBytes: 1_048_576 }
 */
export interface DeliveryClientOptions extends DeliveryRules {
  readonly timeoutMs: number
  readonly maxResponseBytes: number
  /** The resolver under the guard; default the package's c-ares resolver. Tests inject one. */
  readonly resolver?: HostResolver
  /** Nameservers for the default resolver (tests point it at a local server). */
  readonly servers?: readonly string[]
}

/**
 * The package's own delivery client (see the module docs). Built once per app at boot, so a bad
 * `endpoints.allow` entry stops the boot instead of failing every delivery.
 *
 * @example
 * const http = createDeliveryClient({ ports: [443], allow: [], timeoutMs: 15_000, maxResponseBytes: 1_048_576 })
 */
export function createDeliveryClient(options: DeliveryClientOptions): HttpClient {
  const inner =
    options.resolver ??
    createDnsResolver({
      timeoutMs: dnsTimeoutMs(options.timeoutMs),
      ...(options.servers === undefined ? {} : { servers: options.servers }),
    })
  // `ports`: framework 0.7's client reaches only 80 and 443 unless told otherwise (RFC-0042 N1),
  // so it gets `endpoints.ports` too, or an operator's extra port (8443) would pass checkTarget
  // and then be refused at send time. Framework 0.5 and 0.6 have no such option and ignore it; it
  // goes in through a variable because their `HttpClientOptions` type doesn't list it.
  const clientOptions = {
    allow: [...options.allow],
    ports: [...options.ports],
    timeoutMs: options.timeoutMs,
    maxBytes: options.maxResponseBytes,
    maxRedirects: 0,
    resolver: guardResolver(inner, options),
  }
  return new HttpClient(clientOptions)
}

/**
 * The checks an attempt runs before anything is resolved or sent; `undefined` when the target
 * may be tried. The rules are re-applied at send time because the settings may have changed
 * since the URL was saved, and because an app-bound client brings none of them.
 *
 * - `invalid_url` (failed for good, the endpoint stays enabled): unparsable, a scheme other than
 *   `https:` (`http:` only while `allowHttp` is on), or a port outside `endpoints.ports`. Not an
 *   attack on its own: an operator who narrowed the ports, or turned `allowHttp` off, fixes it by
 *   changing the URL or the setting. So a saved `http:` URL stops being sent in clear text as soon
 *   as `allowHttp` is off, whatever its port.
 * - `ssrf_blocked` (the endpoint is disabled): the app's own host, a single-label or internal
 *   name that `endpoints.allow` doesn't list (an empty label always), an IP literal while `allowIpLiterals` is off, or a refused literal
 *   address.
 *
 * @example
 * checkTarget('https://hooks.example.com:8443/in', { ports: [443], allow: [] }) // 'invalid_url'
 */
export function checkTarget(target: string, rules: DeliveryRules): AttemptError | undefined {
  if (!URL.canParse(target)) return 'invalid_url'
  const url = new URL(target)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && rules.allowHttp === true))
    return 'invalid_url'
  if (!rules.ports.includes(effectivePort(url))) return 'invalid_url'
  const host = normalizeHost(url.hostname)
  const addresses = new AddressRules(rules)
  if (isIpLiteral(host))
    return rules.allowIpLiterals !== true || addresses.refusesAddress(host)
      ? 'ssrf_blocked'
      : undefined
  if (addresses.refusesHost(host)) return 'ssrf_blocked'
  // An internal name listed in endpoints.allow is allowed (A-22); its addresses are still checked.
  if (isInternalName(host) && !listedInternalName(host, addresses)) return 'ssrf_blocked'
  return undefined
}
