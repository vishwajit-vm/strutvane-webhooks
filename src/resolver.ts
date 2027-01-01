/**
 * The package's own DNS resolver for deliveries (RFC-0035 §6.1 step 3, gap 13).
 *
 * **Why not the framework's default:** it calls `dns.lookup`, which runs `getaddrinfo` on the
 * libuv threadpool (four threads by default) and has no timeout. A nameserver that never answers
 * would hold a thread for the OS resolver's whole retry cycle, and a few such endpoints would
 * stall every other `fs`, `crypto` and DNS call of the process. The client's deadline also starts
 * only after resolution would have finished (gap 13).
 *
 * So deliveries resolve with `dns.promises.Resolver` (c-ares: asynchronous sockets, off the
 * threadpool), querying A and AAAA in parallel with `tries: 1` and a timeout of at most
 * min(5 s, `delivery.timeoutMs` / 3), backed by a hard timer because c-ares tries each configured
 * nameserver in turn. IPv4 answers come first: the framework connects to the first checked
 * address and has no fallback to the other family yet (gap 17).
 *
 * c-ares queries DNS only: it reads no hosts file and adds no search domains, so `intranet` or a
 * name in `/etc/hosts` can't be made to point inside the network through the delivery path.
 *
 * @module
 */
import { promises as dns } from 'node:dns'

/**
 * A host-name resolver as the framework's `HttpClient` takes it (`resolver` option).
 *
 * Spelled out rather than read from `HttpClientOptions`: framework 0.7 widens that option to
 * `'system' | 'dns' | DnsResolver` and passes an `AbortSignal` (RFC-0042 N1), while 0.5 and 0.6
 * take `(hostname) => Promise<readonly string[]>`. This shape is a valid resolver for both.
 *
 * @example
 * const resolver: HostResolver = async () => ['93.184.215.14']
 */
export type HostResolver = (hostname: string, signal?: AbortSignal) => Promise<readonly string[]>

/** The longest a delivery's DNS resolution may take, whatever the attempt timeout. */
export const MAX_DNS_TIMEOUT_MS = 5_000

/**
 * The DNS timeout for an attempt timeout: min(5 s, `timeoutMs` / 3), at least 1 ms. A third
 * leaves the connection, TLS and the response two thirds of the attempt.
 *
 * @example
 * dnsTimeoutMs(15_000) // 5000
 * dnsTimeoutMs(3_000) // 1000
 */
export function dnsTimeoutMs(attemptTimeoutMs: number): number {
  return Math.max(1, Math.min(MAX_DNS_TIMEOUT_MS, Math.floor(attemptTimeoutMs / 3)))
}

/**
 * Options for {@link createDnsResolver}.
 *
 * @example
 * const options: DnsResolverOptions = { timeoutMs: 5_000 }
 */
export interface DnsResolverOptions {
  /** The longest one resolution may take (see {@link dnsTimeoutMs}). */
  readonly timeoutMs: number
  /** Nameservers (`'1.1.1.1'`, `'127.0.0.1:5353'`); default: the system's. Tests set one. */
  readonly servers?: readonly string[]
}

/**
 * A resolver on c-ares with a timeout (see the module docs). It rejects with an error whose
 * `code` is the DNS error (`ENOTFOUND`, `ETIMEOUT`…) when neither family answered in time; the
 * framework's client reports that as `dns_failed`, a retryable failure, and sends nothing.
 *
 * @example
 * new HttpClient({ resolver: createDnsResolver({ timeoutMs: dnsTimeoutMs(15_000) }) })
 */
export function createDnsResolver(options: DnsResolverOptions): HostResolver {
  const timeout = Math.max(1, Math.floor(options.timeoutMs))
  return (hostname) =>
    new Promise<readonly string[]>((resolve, reject) => {
      // One c-ares channel per resolution, so cancelling a slow one never cancels another's.
      const resolver = new dns.Resolver({ timeout, tries: 1 })
      if (options.servers !== undefined) resolver.setServers([...options.servers])
      const answers: { v4: string[] | undefined; v6: string[] | undefined } = {
        v4: undefined,
        v6: undefined,
      }
      let pending = 2
      let firstError: unknown
      let done = false
      const finish = (): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolver.cancel()
        const addresses = [...(answers.v4 ?? []), ...(answers.v6 ?? [])]
        if (addresses.length > 0) resolve(addresses)
        else reject(firstError ?? dnsError('ENODATA', hostname))
      }
      const timer = setTimeout(() => {
        firstError ??= dnsError('ETIMEOUT', hostname)
        finish()
      }, timeout)
      const settle = (family: 'v4' | 'v6', query: Promise<string[]>): void => {
        void query
          .then(
            (found) => {
              answers[family] = found
            },
            (error: unknown) => {
              firstError ??= error
            },
          )
          .finally(() => {
            pending -= 1
            if (pending === 0) finish()
          })
      }
      settle('v4', resolver.resolve4(hostname))
      settle('v6', resolver.resolve6(hostname))
    })
}

function dnsError(code: string, hostname: string): Error {
  return Object.assign(new Error(`${code}: ${hostname.slice(0, 253)} did not resolve in time.`), {
    code,
  })
}
