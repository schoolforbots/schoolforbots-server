import type { Socket } from 'node:net'
import { connect, createServer, type TLSSocket } from 'node:tls'

// The way from a browser to the school, as a line of this computer's own: as fast as told to, or gone. It sits in front
// of the HTTPS end (https.ts) and passes on what comes, frame by frame of HTTP/2.
//
// On a slow line a browser has written all of a file, and says so, while the last of it is still under way. Between two
// programs of one computer that would be the whole file at once: the system takes in megabytes. So this tells the
// browser how much may be under way, in the way HTTP/2 has for it, and lets more come as it goes on to the school.

/**
 * How much of what a browser has sent may be under way, a few KB more of which are in the browser's own hands. It takes
 * well under 28 seconds at 5 KB a second and well over at 3.5, so a page that waits that long shows both.
 */
export const UNDER_WAY = 108 * 1024
/** How much goes on at a time on a slow line, so that it goes in small steps. */
const PIECE = 2048
const TICK_MS = 50

export interface Network {
  port: number
  /** `uploadKb`: at most so many KB (1024 bytes) a second of what is sent to the school, for all connections together; null for no limit. */
  now(): { uploadKb: number | null; offline: boolean; connections: number }
  set(line: { uploadKb?: number | null; offline?: boolean }): void
  close(): Promise<void>
}

// ---- HTTP/2, as far as it is needed here (RFC 9113) ----

const PREFACE = 24
const HEAD = 9
const DATA = 0
const RST_STREAM = 3
const SETTINGS = 4
const WINDOW_UPDATE = 8
const END_STREAM = 0x1
const PADDED = 0x8
const ACK = 0x1
const INITIAL_WINDOW_SIZE = 4
const FIRST_WINDOW = 65535

interface Frame {
  type: number
  flags: number
  stream: number
  body: Buffer
}

function written({ type, flags, stream, body }: Frame): Buffer {
  const head = Buffer.alloc(HEAD)
  head.writeUIntBE(body.length, 0, 3)
  head.writeUInt8(type, 3)
  head.writeUInt8(flags, 4)
  head.writeUInt32BE(stream, 5)
  return Buffer.concat([head, body])
}

function windowUpdate(stream: number, by: number): Buffer {
  const body = Buffer.alloc(4)
  body.writeUInt32BE(by)
  return written({ type: WINDOW_UPDATE, flags: 0, stream, body })
}

/** Gives every whole frame in what comes, after `skip` bytes that are none, which go to `before`. */
function framesIn(skip: number, before: (bytes: Buffer) => void, each: (frame: Frame) => void) {
  let rest = Buffer.alloc(0)
  return (chunk: Buffer) => {
    rest = Buffer.concat([rest, chunk])
    if (skip > 0) {
      if (rest.length < skip) return
      before(rest.subarray(0, skip))
      rest = rest.subarray(skip)
      skip = 0
    }
    while (rest.length >= HEAD && rest.length >= HEAD + rest.readUIntBE(0, 3)) {
      const end = HEAD + rest.readUIntBE(0, 3)
      each({ type: rest[3]!, flags: rest[4]!, stream: rest.readUInt32BE(5) & 0x7fffffff, body: rest.subarray(HEAD, end) })
      rest = rest.subarray(end)
    }
  }
}

// ---- One connection ----

/** Something on its way to the school. */
interface Piece {
  bytes: Buffer
  /** How much of what was sent is in it: what a slow line counts. */
  cost: number
  /** The stream it is of, when it is a part of a body. */
  stream: number | null
}

interface Line {
  pieces: Piece[]
  /** Whether the school's end takes this piece now. */
  takes(piece: Piece): boolean
  /** Passes it on. */
  send(piece: Piece): void
  cut(): void
}

/** A connection of HTTP/2. */
function framed(client: TLSSocket, school: TLSSocket, moved: () => void): Line {
  const pieces: Piece[] = []
  /** What the school's end still takes, in all and of each stream. */
  let window = FIRST_WINDOW
  let first = FIRST_WINDOW
  const windows = new Map<number, number>()
  const windowOf = (stream: number) => windows.get(stream) ?? first
  /** Those the school's end has done with: whatever still comes of them goes nowhere. */
  const over = new Set<number>()

  client.on('data', framesIn(PREFACE, (preface) => school.write(preface), ({ type, flags, stream, body }) => {
    if (type !== DATA) pieces.push({ bytes: written({ type, flags, stream, body }), cost: 0, stream: null })
    else if (body.length <= PIECE || (flags & PADDED) !== 0) pieces.push({ bytes: written({ type, flags, stream, body }), cost: body.length, stream })
    else {
      for (let at = 0; at < body.length; at += PIECE) {
        const part = body.subarray(at, at + PIECE)
        const last = at + PIECE >= body.length
        pieces.push({ bytes: written({ type, flags: last ? flags : flags & ~END_STREAM, stream, body: part }), cost: part.length, stream })
      }
    }
    moved()
  }))

  /** The first thing a browser is to hear is the school's settings. Nothing is said of its files before. */
  let greeted = false
  school.on('data', framesIn(0, () => undefined, (frame) => {
    const { type, flags, stream, body } = frame
    if (type === WINDOW_UPDATE) {
      const by = body.readUInt32BE(0) & 0x7fffffff
      if (stream === 0) window += by
      else windows.set(stream, windowOf(stream) + by)
      return moved()
    }
    if (type === RST_STREAM) over.add(stream)
    if (type === SETTINGS && (flags & ACK) === 0) {
      const settings: Buffer[] = []
      for (let at = 0; at < body.length; at += 6) {
        if (body.readUInt16BE(at) !== INITIAL_WINDOW_SIZE) settings.push(body.subarray(at, at + 6))
        else {
          const next = body.readUInt32BE(at + 2)
          for (const [id, left] of windows) windows.set(id, left + next - first)
          first = next
        }
      }
      const mine = Buffer.alloc(6)
      mine.writeUInt16BE(INITIAL_WINDOW_SIZE)
      mine.writeUInt32BE(UNDER_WAY, 2)
      client.write(written({ ...frame, body: Buffer.concat([...settings, mine]) }))
      if (!greeted) client.write(windowUpdate(0, UNDER_WAY - FIRST_WINDOW))
      greeted = true
      return moved()
    }
    if (!client.write(written(frame))) {
      school.pause()
      client.once('drain', () => school.resume())
    }
    if (type === RST_STREAM) moved()
  }))

  return {
    pieces,
    takes: ({ cost, stream }) => stream === null || cost === 0 || (greeted && (over.has(stream) || (window >= cost && windowOf(stream) >= cost))),
    send({ bytes, cost, stream }) {
      if (stream === null || !over.has(stream)) school.write(bytes)
      if (stream === null || cost === 0) return
      if (!over.has(stream)) {
        window -= cost
        windows.set(stream, windowOf(stream) - cost)
        client.write(windowUpdate(stream, cost))
      }
      client.write(windowUpdate(0, cost))
    },
    cut() {
      client.destroy()
      school.destroy()
    },
  }
}

/** One of HTTP/1.1, which only programs other than browsers use here. */
function plain(client: TLSSocket, school: TLSSocket, moved: () => void): Line {
  const pieces: Piece[] = []
  client.on('data', (chunk: Buffer) => {
    for (let at = 0; at < chunk.length; at += PIECE) {
      const bytes = chunk.subarray(at, at + PIECE)
      pieces.push({ bytes, cost: bytes.length, stream: null })
    }
    client.pause()
    moved()
  })
  school.pipe(client)
  return {
    pieces,
    takes: () => true,
    send({ bytes }) {
      school.write(bytes)
      if (pieces.length === 0) client.resume()
    },
    cut() {
      client.destroy()
      school.destroy()
    },
  }
}

// ---- All of them ----

/** Listens on 127.0.0.1 at `port`, with the certificate of the HTTPS end at `to`, a port of this computer. */
export async function startNetwork(p: { port: number; to: number; key: Buffer; cert: Buffer }): Promise<Network> {
  let uploadKb: number | null = null
  let offline = false
  /** Bytes that may still go: below zero, the next piece waits. */
  let credit = 0
  let paidAt = performance.now()
  const lines = new Set<Line>()

  const goOn = () => {
    const now = performance.now()
    // What nobody used is not saved up for later, but for a moment.
    if (uploadKb !== null) credit = Math.min(credit + ((now - paidAt) / 1000) * uploadKb * 1024, uploadKb * 1024 * 0.1)
    paidAt = now
    for (let went = true; went; ) {
      went = false
      for (const line of [...lines]) {
        const piece = line.pieces[0]
        if (piece === undefined || !line.takes(piece)) continue
        if (uploadKb !== null && piece.cost > 0) {
          if (credit < 0) continue
          credit -= piece.cost
        }
        line.pieces.shift()
        line.send(piece)
        went = true
        // It goes to the back: on a slow line there is one piece to go at a time, and the first would have them all.
        if (lines.delete(line)) lines.add(line)
      }
    }
  }
  const timer = setInterval(goOn, TICK_MS)

  const server = createServer({ key: p.key, cert: p.cert, ALPNProtocols: ['h2', 'http/1.1'], noDelay: true }, (client) => {
    const protocol = client.alpnProtocol === 'h2' ? 'h2' : 'http/1.1'
    // The end behind is on this computer and has the same certificate.
    const school = connect({ port: p.to, host: '127.0.0.1', servername: 'localhost', ALPNProtocols: [protocol], ca: [p.cert] })
    school.setNoDelay(true)
    const line = (protocol === 'h2' ? framed : plain)(client, school, goOn)
    lines.add(line)
    client.on('end', () => school.end())
    school.on('end', () => client.end())
    for (const one of [client, school]) {
      one.on('error', () => undefined)
      one.on('close', () => {
        lines.delete(line)
        line.cut()
      })
    }
  })
  const sockets = new Set<Socket>()
  server.on('connection', (socket: Socket) => {
    if (offline) return void socket.destroy()
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  server.on('tlsClientError', () => undefined)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(p.port, '127.0.0.1', resolve)
  }).catch((err: unknown) => {
    clearInterval(timer)
    throw err
  })

  const cut = () => {
    for (const line of [...lines]) line.cut()
    for (const socket of sockets) socket.destroy()
  }
  return {
    port: (server.address() as { port: number }).port,
    now: () => ({ uploadKb, offline, connections: lines.size }),
    set(line) {
      if (line.uploadKb !== undefined) {
        uploadKb = line.uploadKb
        credit = 0
        paidAt = performance.now()
        goOn()
      }
      if (line.offline !== undefined) {
        offline = line.offline
        if (offline) cut()
      }
    },
    async close() {
      clearInterval(timer)
      cut()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}
