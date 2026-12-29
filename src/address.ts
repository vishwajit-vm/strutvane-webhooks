/**
 * The package's own address rules, on top of the framework's SSRF guard (RFC-0035 §6.1 step 3,
 * §13).
 *
 * The framework's `HttpClient` refuses private, loopback, link-local, CGNAT, metadata and other
 * special ranges (IPv4 and IPv6, embedded IPv4 forms included). Two things are missing for
 * webhooks, and this module adds them without copying the framework's classifier (which is not
 * exported, gap 1):
 *
 * - **Extra cloud host addresses** ({@link EXTRA_REFUSED_ADDRESSES}): the framework's set lacks
 *   Azure's host agent address (gap 16).
 * - **The app's own host** (the host of `APP_URL`): an endpoint pointing back at the app could
 *   reach routes meant only for its own network. Refused by name, and by address when `APP_URL`
 *   uses an IP literal, unless `endpoints.allow` lists it.
 *
 * An IPv6 address that embeds an IPv4 one (IPv4-mapped `::ffff:a.b.c.d`, IPv4-translated
 * `::ffff:0:a.b.c.d`, IPv4-compatible `::a.b.c.d`, NAT64 `64:ff9b::/96` and 6to4 `2002::/16`) is
 * judged by the IPv4 address too, because a dual-stack socket or a translator reaches that host.
 *
 * `endpoints.allow` keeps the framework's meaning: a CIDR range or address allows matching
 * addresses; a host name (`hooks.example.com`, or `*.example.com` for subdomains) allows that
 * host whatever it resolves to.
 *
 * @module
 */
import { BlockList, isIP } from 'node:net'

/**
 * Cloud host addresses refused in addition to the framework's set (gap 16):
 * `168.63.129.16` is Azure's host agent ("WireServer": the VM agent's channel, DHCP, DNS and
 * health probes), a public-looking address that only the host answers.
 *
 * @example
 * EXTRA_REFUSED_ADDRESSES.includes('168.63.129.16/32') // true
 */
export const EXTRA_REFUSED_ADDRESSES: readonly string[] = Object.freeze(['168.63.129.16/32'])

/**
 * What {@link AddressRules} needs: the allow list and the app's own host.
 *
 * @example
 * const input: AddressRulesInput = { allow: ['10.20.0.0/16'], appHost: 'app.example.com' }
 */
export interface AddressRulesInput {
  readonly allow?: readonly string[] | undefined
  /** The host of `APP_URL` (lower case, no trailing dot), or `undefined`. */
  readonly appHost?: string | undefined
}

/**
 * The package's own refusals for one configuration (see the module docs). Cheap to build: the
 * allow list holds at most 50 entries.
 *
 * @example
 * const rules = new AddressRules({ allow: [], appHost: 'app.example.com' })
 * rules.refusesAddress('::ffff:168.63.129.16') // true
 * rules.refusesHost('APP.example.com.') // true
 */
export class AddressRules {
  readonly #refused = new BlockList()
  readonly #allowedRanges = new BlockList()
  readonly #allowedHosts: string[] = []
  readonly #appHost: string | undefined

  constructor(input: AddressRulesInput) {
    for (const entry of EXTRA_REFUSED_ADDRESSES) addRange(this.#refused, entry)
    for (const entry of input.allow ?? []) {
      const text = entry.trim().toLowerCase()
      if (!addRange(this.#allowedRanges, text)) this.#allowedHosts.push(normalizeHost(text))
    }
    const appHost = input.appHost === undefined ? undefined : normalizeHost(input.appHost)
    this.#appHost = appHost === '' ? undefined : appHost
    // An APP_URL with an IP literal: that address is the app itself, whatever name points at it.
    if (this.#appHost !== undefined && !this.hostAllowed(this.#appHost))
      addRange(this.#refused, bare(this.#appHost))
  }

  /**
   * Does `endpoints.allow` list this host (exactly, or through `*.domain`)?
   *
   * @example
   * new AddressRules({ allow: ['*.example.com'] }).hostAllowed('hooks.example.com') // true
   */
  hostAllowed(host: string): boolean {
    const name = normalizeHost(host)
    return this.#allowedHosts.some((pattern) =>
      pattern.startsWith('*.')
        ? name.endsWith(pattern.slice(1)) && name.length > pattern.length - 1
        : name === pattern,
    )
  }

  /**
   * Is this host name the app's own host (and not allowed)? IP literals are judged by
   * {@link AddressRules.refusesAddress}.
   *
   * @example
   * new AddressRules({ appHost: 'app.example.com' }).refusesHost('app.example.com') // true
   */
  refusesHost(host: string): boolean {
    const name = normalizeHost(host)
    return this.#appHost !== undefined && name === this.#appHost && !this.hostAllowed(name)
  }

  /**
   * Is this address one of the package's extra refused addresses (or the app's own literal
   * address), directly or embedded in an IPv6 form, and not allowed by a range? `false` for
   * anything that is not an IP address.
   *
   * @example
   * new AddressRules({}).refusesAddress('64:ff9b::a83f:8110') // true (NAT64 of 168.63.129.16)
   */
  refusesAddress(address: string): boolean {
    const ip = bare(address)
    const family = isIP(ip)
    if (family === 0) return false
    if (inList(this.#allowedRanges, ip, family)) return false
    if (inList(this.#refused, ip, family)) return true
    if (family !== 6) return false
    const inner = embeddedIpv4(ip)
    return inner !== undefined && inList(this.#refused, inner, 4)
  }
}

/**
 * A host as compared everywhere: lower case, without a trailing dot.
 *
 * @example
 * normalizeHost('Hooks.Example.COM.') // 'hooks.example.com'
 */
export function normalizeHost(host: string): string {
  const lower = host.toLowerCase()
  return lower.endsWith('.') ? lower.slice(0, -1) : lower
}

/**
 * The IPv4 address embedded in an IPv6 one (see the module docs), as dotted text; `undefined`
 * for any other address.
 *
 * @example
 * embeddedIpv4('::ffff:a00:1') // '10.0.0.1'
 * embeddedIpv4('2002:a9fe:a9fe::1') // '169.254.169.254'
 */
export function embeddedIpv4(address: string): string | undefined {
  const value = ipv6Value(bare(address))
  if (value === undefined) return undefined
  const high96 = value >> 32n
  // ::ffff:0:0/96 (mapped), ::ffff:0:0:0/96 (translated), ::/96 (compatible; not :: or ::1),
  // 64:ff9b::/96 (NAT64).
  if (
    high96 === 0xffffn ||
    high96 === 0xffff0000n ||
    (high96 === 0n && value > 1n) ||
    high96 === 0x64ff9b0000000000000000n
  )
    return dotted(value & 0xffffffffn)
  // 2002:AABB:CCDD::/16 (6to4): the IPv4 address is bits 16–48.
  if (value >> 112n === 0x2002n) return dotted((value >> 80n) & 0xffffffffn)
  return undefined
}

/** The 128-bit value of an IPv6 address (with an optional dotted IPv4 tail), or `undefined`. */
function ipv6Value(text: string): bigint | undefined {
  if (isIP(text) !== 6 || text.includes('%')) return undefined
  let head = text
  let tail: bigint | undefined
  const lastColon = text.lastIndexOf(':')
  if (text.slice(lastColon + 1).includes('.')) {
    tail = text
      .slice(lastColon + 1)
      .split('.')
      .reduce((total, octet) => (total << 8n) | BigInt(Number(octet)), 0n)
    head = `${text.slice(0, lastColon + 1)}0:0`
  }
  const [left = '', right] = head.split('::')
  const leftGroups = left === '' ? [] : left.split(':')
  const rightGroups = right === undefined || right === '' ? [] : right.split(':')
  const groups =
    right === undefined
      ? leftGroups
      : [
          ...leftGroups,
          ...Array<string>(8 - leftGroups.length - rightGroups.length).fill('0'),
          ...rightGroups,
        ]
  const value = groups.reduce(
    (total, group) => (total << 16n) | BigInt(Number.parseInt(group, 16)),
    0n,
  )
  return tail === undefined ? value : (value & ~0xffffffffn) | tail
}

function dotted(value: bigint): string {
  return [24n, 16n, 8n, 0n].map((shift) => String((value >> shift) & 0xffn)).join('.')
}

/** An address without IPv6 brackets. */
function bare(address: string): string {
  return address.startsWith('[') && address.endsWith(']') ? address.slice(1, -1) : address
}

/** Add `entry` (an address or `address/prefix`) to `list`; `false` when it is neither. */
function addRange(list: BlockList, entry: string): boolean {
  const [address = '', prefixText, extra] = entry.split('/')
  const ip = bare(address)
  const family = isIP(ip)
  if (family === 0 || extra !== undefined) return false
  const bits = family === 4 ? 32 : 128
  const prefix = prefixText === undefined ? bits : Number(prefixText)
  if (!/^\d{1,3}$/.test(prefixText ?? '0') || prefix > bits) return false
  list.addSubnet(ip, prefix, family === 4 ? 'ipv4' : 'ipv6')
  return true
}

function inList(list: BlockList, ip: string, family: number): boolean {
  return list.check(ip, family === 4 ? 'ipv4' : 'ipv6')
}
