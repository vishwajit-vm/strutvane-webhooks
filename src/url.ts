/**
 * Endpoint URL rules, checked when an endpoint is created or changed.
 *
 * **This is not the SSRF guard.** Whether a host is safe depends on what its name resolves to at
 * the moment of sending, and that can change after the URL is saved (DNS rebinding, a lapsed
 * domain). So every delivery attempt goes through the framework's `HttpClient`, which resolves the
 * name once, refuses private, loopback, link-local and metadata addresses and connects to the
 * address it checked (see `sender.ts` and `client.ts`). The rules here only refuse what is wrong
 * whatever DNS says, and give the person saving the endpoint a clear message instead of a disabled
 * endpoint later (RFC-0035 §8):
 *
 * - no credentials and no fragment in the URL, at most 2,048 characters;
 * - `https:` only (`http:` when `endpoints.allowHttp`);
 * - the port (explicit, or 443 / 80 by scheme) must be in `endpoints.ports`
 *   (`url_port_not_allowed`);
 * - a host name with at least one dot, after removing one trailing dot (`intranet` and
 *   `intranet.` are refused), and not a name that only ever means "this machine" or "this
 *   network" (`localhost`, `*.local`, `*.internal`…);
 * - IP literals only when `endpoints.allowIpLiterals`, and never one of the package's extra
 *   refused addresses (embedded IPv6 forms included); the framework's ranges are checked on each
 *   attempt (its classifier is not exported, gap 1);
 * - not the app's own host (`APP_URL`) unless `endpoints.allow` lists it
 *   (`url_host_not_allowed`).
 *
 * The same host and port rules run again before every attempt (`checkTarget` in `client.ts`).
 *
 * @module
 */
import type { ValidationIssue } from '@strutvane/framework/contracts'
import { AddressRules } from './address.ts'
import { issue } from './errors.ts'
import { hasControlCharacters } from './names.ts'

/** The longest endpoint URL accepted. */
export const MAX_URL_LENGTH = 2048

/** Host names (and suffixes) that only ever point at this machine or a private network. */
const INTERNAL_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.localdomain',
  '.home.arpa',
] as const
const INTERNAL_NAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
])

/** The URL options in `config/webhooks.ts`. */
export interface UrlRules {
  readonly allowHttp: boolean
  readonly allowIpLiterals: boolean
  /** `endpoints.ports`; default `[443]`, plus 80 when `allowHttp`. */
  readonly ports?: readonly number[]
  /** `endpoints.allow` (only its host names matter here: they may name the app's own host). */
  readonly allow?: readonly string[]
  /** The host of `APP_URL` (lower case, no trailing dot), or `undefined`. */
  readonly appHost?: string | undefined
}

/**
 * The default `endpoints.ports`: 443, plus 80 when `http:` is allowed.
 *
 * @example
 * defaultPorts(false) // [443]
 */
export function defaultPorts(allowHttp: boolean): readonly number[] {
  return allowHttp ? [443, 80] : [443]
}

/**
 * The port a URL connects to: its explicit port, else 80 for `http:` and 443 otherwise.
 *
 * @example
 * effectivePort(new URL('https://hooks.example.com/in')) // 443
 */
export function effectivePort(url: URL): number {
  if (url.port !== '') return Number(url.port)
  return url.protocol === 'http:' ? 80 : 443
}

/**
 * The issues of an endpoint URL (empty when it is acceptable).
 *
 * @example
 * urlIssues('http://localhost:3000/hook', { allowHttp: false, allowIpLiterals: false }) // two issues
 */
export function urlIssues(
  value: unknown,
  rules: UrlRules,
  path: readonly string[] = ['url'],
): ValidationIssue[] {
  if (value === undefined) return [issue(path, 'required', {}, 'url')]
  if (typeof value !== 'string') return [issue(path, 'invalid_type', {}, 'url')]
  if (value.length > MAX_URL_LENGTH)
    return [issue(path, 'too_long', { max: MAX_URL_LENGTH }, 'url')]
  // Control characters and spaces: the WHATWG parser strips some of them silently, so the stored
  // URL would differ from what the person typed.
  if (hasControlCharacters(value, true)) return [issue(path, 'invalid_characters', {}, 'url')]
  if (!URL.canParse(value)) return [issue(path, 'invalid_url', {}, 'url')]
  const url = new URL(value)
  const issues: ValidationIssue[] = []
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && rules.allowHttp))
    issues.push(issue(path, 'url_scheme_not_allowed', {}, 'url'))
  if (url.username !== '' || url.password !== '')
    issues.push(issue(path, 'url_credentials', {}, 'url'))
  if (value.includes('#')) issues.push(issue(path, 'url_fragment', {}, 'url'))
  if (!(rules.ports ?? defaultPorts(rules.allowHttp)).includes(effectivePort(url)))
    issues.push(issue(path, 'url_port_not_allowed', {}, 'url'))
  // One trailing dot is the DNS root ("example.com." is "example.com"): removed before the
  // checks, so "intranet." is still a single-label name.
  const host = url.hostname.toLowerCase().replace(/\.$/, '')
  const addresses = new AddressRules(rules)
  if (isIpLiteral(host)) {
    if (!rules.allowIpLiterals) issues.push(hostIssue(path, 'ip_literal'))
    else if (addresses.refusesAddress(host)) issues.push(hostIssue(path, 'refused_address'))
  } else if (isInternalName(host) && !listedInternalName(host, addresses))
    issues.push(hostIssue(path, 'internal_name'))
  else if (addresses.refusesHost(host)) issues.push(hostIssue(path, 'refused_address'))
  return issues
}

/**
 * Why a host is refused, in `url_host_not_allowed`'s `params.reason` (RFC-0035 §8 has one issue
 * code for every refused host; the reason tells a form which hint to show):
 *
 * - `ip_literal`: an IP address while `endpoints.allowIpLiterals` is off;
 * - `internal_name`: `localhost`, `*.local`, `*.internal`, a single-label name… that
 *   `endpoints.allow` doesn't list;
 * - `refused_address`: this app's own host, or an address deliveries never reach.
 */
export type HostRefusal = 'ip_literal' | 'internal_name' | 'refused_address'

function hostIssue(path: readonly string[], reason: HostRefusal): ValidationIssue {
  return issue(path, 'url_host_not_allowed', { reason }, 'url')
}

/**
 * Is `host` (as the URL parser normalised it) an IP literal? The parser already turns `2130706433`,
 * `0x7f.1` and `0177.0.0.1` into dotted IPv4, and keeps IPv6 in brackets.
 *
 * @example
 * isIpLiteral('127.0.0.1') // true
 * isIpLiteral('[::1]') // true
 */
export function isIpLiteral(host: string): boolean {
  return host.startsWith('[') || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)
}

/**
 * Is `host` a name that only ever means this machine or a private network?
 *
 * @example
 * isInternalName('api.internal') // true
 * isInternalName('intranet') // true (a single label: the OS would add a search domain)
 * isInternalName('api.internal.') // true (an empty label: never a public name; resolvers differ)
 */
export function isInternalName(host: string): boolean {
  // An empty label (`a..b`, or a second trailing dot left after one was removed) is not a valid
  // public name, and resolvers treat it differently: refused like an internal one.
  if (INTERNAL_NAMES.has(host) || !host.includes('.') || host.split('.').includes('')) return true
  return INTERNAL_SUFFIXES.some((suffix) => host.endsWith(suffix))
}

/**
 * Does `endpoints.allow` name this internal host (exactly, or through `*.domain`)? The README
 * promises that listed hosts are reachable "despite the guard" (acceptance A-22: a local receiver
 * at `host.docker.internal` was refused). The addresses it resolves to are still checked on every
 * attempt, so the allow list must also hold their range (`192.168.65.0/24`). A name with an empty
 * label (`a..b`) is never allowed: resolvers treat it differently.
 *
 * @example
 * listedInternalName('host.docker.internal', new AddressRules({ allow: ['host.docker.internal'] })) // true
 */
export function listedInternalName(host: string, addresses: AddressRules): boolean {
  return !host.split('.').includes('') && addresses.hostAllowed(host)
}

/**
 * The URL with only its origin and path, for logs and screens: the query string may carry a token
 * the receiver asked for, so it is never logged.
 *
 * @example
 * displayUrl('https://hooks.example.com/in?token=abc') // 'https://hooks.example.com/in'
 */
export function displayUrl(value: string): string {
  if (!URL.canParse(value)) return '(invalid url)'
  const url = new URL(value)
  return `${url.origin}${url.pathname}`
}
