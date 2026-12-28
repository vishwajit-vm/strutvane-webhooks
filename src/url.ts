/**
 * Endpoint URL rules, checked when an endpoint is created or changed.
 *
 * **This is not the SSRF guard.** Whether a host is safe depends on what its name resolves to at
 * the moment of sending, and that can change after the URL is saved (DNS rebinding, a lapsed
 * domain). So every delivery attempt goes through the framework's `HttpClient`, which resolves the
 * name once, refuses private, loopback, link-local and metadata addresses and connects to the
 * address it checked (see `delivery.ts`). The rules here only refuse what is wrong whatever DNS
 * says, and give the person saving the endpoint a clear message instead of a disabled endpoint
 * later: no credentials in the URL, `https:` only, host names rather than IP literals, and no
 * names that only ever mean "this machine" or "this network".
 *
 * @module
 */
import type { ValidationIssue } from '@strutvane/framework/contracts'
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
    issues.push(issue(path, url.protocol === 'http:' ? 'insecure_url' : 'invalid_url', {}, 'url'))
  if (url.username !== '' || url.password !== '')
    issues.push(issue(path, 'url_credentials', {}, 'url'))
  if (value.includes('#')) issues.push(issue(path, 'url_fragment', {}, 'url'))
  const host = url.hostname.toLowerCase().replace(/\.$/, '')
  if (isIpLiteral(host)) {
    if (!rules.allowIpLiterals) issues.push(issue(path, 'ip_literal', {}, 'url'))
  } else if (isInternalName(host)) issues.push(issue(path, 'internal_host', {}, 'url'))
  return issues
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
 */
export function isInternalName(host: string): boolean {
  if (INTERNAL_NAMES.has(host) || !host.includes('.')) return true
  return INTERNAL_SUFFIXES.some((suffix) => host.endsWith(suffix))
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
