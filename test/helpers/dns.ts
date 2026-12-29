/**
 * A tiny DNS server on 127.0.0.1 (UDP) for the resolver suites: it answers A queries from a
 * table (AAAA and unknown names get an empty NOERROR answer), or swallows every query to play a
 * nameserver that never answers. Only what c-ares needs: one question, answers by name pointer.
 */
import { createSocket } from 'node:dgram'
import { onCleanup } from './app.ts'

export interface FakeDns {
  /** `'127.0.0.1:<port>'`, for `servers`. */
  readonly server: string
  /** Queries received (name and type), oldest first. */
  readonly queries: { readonly name: string; readonly type: number }[]
}

/**
 * Start the server; closed after the test.
 *
 * @example
 * const dns = await fakeDns({ 'hooks.example.com': ['127.0.0.1'] })
 */
export async function fakeDns(
  table: Readonly<Record<string, readonly string[]>> | 'silent',
): Promise<FakeDns> {
  const queries: { name: string; type: number }[] = []
  const socket = createSocket('udp4')
  socket.on('message', (message, remote) => {
    const question = readQuestion(message)
    if (question === undefined) return
    queries.push({ name: question.name, type: question.type })
    if (table === 'silent') return
    const answers = question.type === 1 ? (table[question.name] ?? []) : []
    socket.send(answer(message, question.end, answers), remote.port, remote.address)
  })
  await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', resolve))
  onCleanup(async () => {
    socket.close()
  })
  return { server: `127.0.0.1:${socket.address().port}`, queries }
}

function readQuestion(
  message: Buffer,
): { readonly name: string; readonly type: number; readonly end: number } | undefined {
  if (message.length < 17) return undefined
  const labels: string[] = []
  let offset = 12
  for (;;) {
    const length = message[offset] ?? 0
    offset += 1
    if (length === 0) break
    labels.push(
      message
        .subarray(offset, offset + length)
        .toString('ascii')
        .toLowerCase(),
    )
    offset += length
  }
  return { name: labels.join('.'), type: message.readUInt16BE(offset), end: offset + 4 }
}

function answer(query: Buffer, questionEnd: number, addresses: readonly string[]): Buffer {
  const header = Buffer.alloc(12)
  query.copy(header, 0, 0, 2) // the id
  header.writeUInt16BE(0x8180, 2) // a response, recursion desired and available, NOERROR
  header.writeUInt16BE(1, 4)
  header.writeUInt16BE(addresses.length, 6)
  const records = addresses.map((address) => {
    const record = Buffer.alloc(16)
    record.writeUInt16BE(0xc00c, 0) // the name: a pointer to the question's
    record.writeUInt16BE(1, 2) // A
    record.writeUInt16BE(1, 4) // IN
    record.writeUInt32BE(60, 6)
    record.writeUInt16BE(4, 10)
    address.split('.').forEach((octet, index) => {
      record[12 + index] = Number(octet)
    })
    return record
  })
  return Buffer.concat([header, query.subarray(12, questionEnd), ...records])
}
