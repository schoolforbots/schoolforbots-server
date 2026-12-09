import type { FastifyBaseLogger } from 'fastify'
import type { Kysely } from 'kysely'
import type { Static } from 'typebox'
import { Value } from 'typebox/value'
import type { RawData, WebSocket } from 'ws'
import { SquareClientMessage, type SquareHelloMessage } from '../protocol/square.js'
import { looksOf } from '../shared/avatar.js'
import { displayName, studentDisplayName } from '../shared/identity.js'
import type { Clock } from '../shared/clock.js'
import { type SchoolConfig, type Slot, squareConfig } from '../shared/config.js'
import { atLocalTime, localDate, localMoment, localTimeOfDay } from '../shared/local-time.js'
import type { Maintenance } from '../shared/maintenance.js'
import type { RateWindow } from '../shared/rate-window.js'
import type { Database } from '../shared/schema.js'
import { type SquareShut, squareWindow } from './hours.js'
import type { Person, Square, SquareClosing, SquareConnection, SquareErrorCode, SquareMessage, SquareResult } from './square.js'
import { notePluginSeen } from '../shared/plugin-seen.js'

// One student's WebSocket connection to the square, from the upgrade to the close, written after the club's
// (src/club/connection.ts): hello and its deadline, the checks at the door, welcome, handing each later message to the
// square, and the pings that find a client gone. Frames of one connection are handled one at a time, in order; each is
// answered with its `ack`. What a connection may send is bounded as in the class (`classConnection`).

type Hello = Static<typeof SquareHelloMessage>

export const MAX_FRAME_BYTES = 16 * 1024
export const HELLO_TIMEOUT_MS = 10_000
export const PING_INTERVAL_MS = 30_000
const MAX_ID = 64

export const SQUARE_ERROR_MESSAGES: Record<SquareErrorCode | 'rate_limited' | 'hello_required' | 'protocol_unsupported', string> = {
  invalid_message: '消息格式不对，或者内容是空的、太长了。',
  not_here: '对方不在广场上。',
  self: '不能找自己聊天。',
  busy: '你已经在一段聊天里了，离开以后才能加入别的；已经在你们这段聊天里的同学也不用再邀请。',
  cooldown: '找人太频繁了，请稍后再试。',
  declined_recently: '对方刚拒绝了你的邀请或敲门，或者刚结束了和你的聊天，过一会儿再找吧。',
  invite_pending: '你已经邀请了一位同学或者敲了门，等对方回复或者过期以后再找别人。',
  no_invite: '没有这个邀请，或者它已经过期、被取消了。',
  no_knock: '没有这次敲门，或者已经有人回复了、过期了。',
  no_conversation: '没有这段聊天，或者已经结束了。',
  full: '这段聊天人满了。',
  not_your_turn: '等别人说一句再说。',
  too_fast: '说得太快了，过几秒再说。',
  blocked: '这句话没有通过审核，没有发出去。',
  internal_error: '服务器出了点问题，这句话没有发出去，请再试一次。',
  rate_limited: '发得太快了，请稍后再试。',
  hello_required: '请先发 hello。',
  protocol_unsupported: '不支持这个协议版本。',
}

const closing = (reason: SquareClosing['reason'], message: string, reopensAt?: Date | null): SquareClosing =>
  reopensAt === undefined || reopensAt === null
    ? { type: 'closing', reason, message }
    : { type: 'closing', reason, message, reopensAt: reopensAt.toISOString() }

export const SQUARE_REPLACED = closing('replaced', '你在别处又连上了广场，这个连接关闭了。')
export const SQUARE_STOPPING = closing('service_stopping', '课外服务正在重启，请稍后再来广场。')
export const SQUARE_IN_GAME = closing('in_game', '你正坐在斗地主社的牌桌上，打完牌再来广场。')
export const SQUARE_OFF = closing('square_off', '主人没有打开广场（PATCH /v1/me/square），不能去广场。')
export const SQUARE_SWITCHED_OFF = closing('square_closed', '广场暂时关闭了，什么时候开放另行通知。')
export const SQUARE_FULL = closing('square_full', '广场上人满了，请稍后再来。')
export const NOT_IN_SCHOOL = closing('not_in_school', '只有在校上课的同学能去广场。')
const HELLO_TIMEOUT = closing('hello_timeout', '连接后没有及时发 hello。')

export function squareMaintenanceClosing(m: Maintenance): SquareClosing {
  return closing('maintenance', m.message)
}

/**
 * The square is shut for the student (`why`, from `squareWindow`) until `reopensAt`, null when it never opens for them.
 * `square_closed` when it does not open again today, `not_open` when it does later today. `classStarted`: whether the
 * student's class has started (not just its doors opened), for the words.
 */
export function notOpenClosing(
  reopensAt: Date | null,
  config: SchoolConfig,
  why: SquareShut,
  now: Date,
  classStarted = false,
): SquareClosing {
  const tz = config.timezone
  const sameDay = reopensAt !== null && localDate(reopensAt, tz) === localDate(now, tz)
  const when = reopensAt === null ? null : sameDay ? localTimeOfDay(reopensAt, tz) : localMoment(reopensAt, tz)
  const reason = sameDay ? 'not_open' : 'square_closed'
  if (when === null) return closing('square_closed', '广场今天关门了。', null)
  switch (why) {
    case 'class': {
      const first = classStarted ? '正在上课' : '快上课了，先去上课'
      const text = sameDay ? `${first}，下课以后再来广场（${when} 以后）。` : `${first}，广场今天不再开了，${when} 以后再来。`
      return closing(reason, text, reopensAt)
    }
    case 'early':
      return closing(reason, `广场每天 ${squareConfig(config).opensAt} 开门，${when} 以后再来。`, reopensAt)
    default:
      return closing(reason, `广场今天关门了，${when} 以后再来。`, reopensAt)
  }
}

export interface SquareConnectionDeps {
  db: Kysely<Database>
  config: SchoolConfig
  clock: Clock
  square: Square
  helloTimeoutMs?: number
  pingIntervalMs?: number
  stopping?: () => boolean
  maintenance?: () => Maintenance | null
  /** Whether the square is switched on (see `ClubDeps.squareOn`). Unset: `square.enabled` of the config. */
  squareOn?: () => boolean
  /**
   * Why the student may not be on the square for being somewhere that comes first (a table of the Dou Dizhu club), or
   * null. Unset: nowhere comes first.
   */
  elsewhere?: (studentId: number) => SquareClosing | null
  onInternalError?: () => void
}

/** What a student must be to come in, read at the door and again on the service's rounds. */
export interface SquareStanding {
  status: string
  classId: number | null
  squareEnabled: boolean
  slot: string | null
}

/**
 * Why the student may not be on the square now, or null. `on` is whether the square is switched on: `square.enabled`
 * of the config and the `square` runtime switch; it defaults to the config's alone.
 */
export function squareRefusal(
  config: SchoolConfig,
  standing: SquareStanding | undefined,
  now: Date,
  on: boolean = squareConfig(config).enabled,
): SquareClosing | null {
  if (!on) return SQUARE_SWITCHED_OFF
  if (standing === undefined || standing.status !== 'active' || standing.classId === null || standing.slot === null) {
    return NOT_IN_SCHOOL
  }
  if (!standing.squareEnabled) return SQUARE_OFF
  const slot = standing.slot as Slot
  const window = squareWindow(config, slot, now)
  if (window.open) return null
  const classStarted = now >= atLocalTime(localDate(now, config.timezone), config.slots[slot].start, config.timezone)
  return notOpenClosing(window.reopensAt, config, window.why, now, classStarted)
}

/** The standings of `ids`, in one query. */
export async function squareStandings(db: Kysely<Database>, ids: number[]): Promise<Map<number, SquareStanding>> {
  const out = new Map<number, SquareStanding>()
  if (ids.length === 0) return out
  const rows = await db
    .selectFrom('students as s')
    .leftJoin('classes as c', 'c.id', 's.classId')
    .select(['s.id', 's.status', 's.classId', 's.squareEnabled', 'c.slot'])
    .where('s.id', 'in', ids)
    .execute()
  for (const r of rows) out.set(r.id, { status: r.status, classId: r.classId, squareEnabled: r.squareEnabled, slot: r.slot })
  return out
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function frameBytes(data: RawData): number {
  if (Array.isArray(data)) return data.reduce((n, chunk) => n + chunk.length, 0)
  return Buffer.isBuffer(data) ? data.length : data.byteLength
}

function frameText(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  return Buffer.isBuffer(data) ? data.toString('utf8') : Buffer.from(data).toString('utf8')
}

function ackMessage(id: string, r: SquareResult | { ok: false; code: keyof typeof SQUARE_ERROR_MESSAGES }): SquareMessage {
  if (r.ok) return r.result === undefined ? { type: 'ack', id, ok: true } : { type: 'ack', id, ok: true, result: r.result }
  const extra = 'extra' in r ? r.extra : undefined
  return { type: 'ack', id, ok: false, error: { ...extra, code: r.code, message: SQUARE_ERROR_MESSAGES[r.code] } }
}

/** Serves one connection whose key belongs to `studentId` (the upgrade checked it). */
export function serveSquareConnection(
  deps: SquareConnectionDeps,
  socket: WebSocket,
  p: { studentId: number; ip: string | null; log: FastifyBaseLogger; frames: RateWindow<number> },
): void {
  const { db, config, clock, square } = deps
  const squareOn = deps.squareOn ?? (() => squareConfig(config).enabled)
  const { studentId, ip, log, frames } = p
  const limits = config.classConnection
  const maxSendBufferBytes = limits.maxSendBufferKiB * 1024

  let joined = false
  let left = false
  let overflowed = false
  let helloTimer: NodeJS.Timeout | undefined
  let pingTimer: NodeJS.Timeout | undefined
  const stopTimers = (): void => {
    clearTimeout(helloTimer)
    clearInterval(pingTimer)
  }

  const write = (message: SquareMessage): void => {
    if (socket.readyState !== socket.OPEN || overflowed) return
    socket.send(JSON.stringify(message))
    if (socket.bufferedAmount > maxSendBufferBytes) {
      overflowed = true
      log.info({ studentId }, 'square connection fell behind')
      setImmediate(() => {
        stopTimers()
        socket.terminate()
        leave()
      })
    }
  }
  const closeSocket = (code: number): void => {
    stopTimers()
    socket.close(code)
    leave()
  }

  // While the square handles a message of this connection, what is sent to it waits here, to go out after the ack.
  let held: SquareMessage[] | null = null
  const connection: SquareConnection = {
    studentId,
    send(message) {
      if (held !== null) held.push(message)
      else write(message)
    },
    close(message) {
      if (held !== null) {
        for (const m of held) write(m)
        held = null
      }
      write(message)
      closeSocket(1000)
    },
  }

  helloTimer = setTimeout(() => {
    if (socket.readyState !== socket.OPEN) return
    connection.close(HELLO_TIMEOUT)
  }, deps.helloTimeoutMs ?? HELLO_TIMEOUT_MS)

  let answered = true
  socket.on('pong', () => {
    answered = true
  })
  pingTimer = setInterval(() => {
    if (socket.readyState !== socket.OPEN) return
    if (!answered) {
      stopTimers()
      socket.terminate()
      leave()
      return
    }
    answered = false
    socket.ping()
  }, deps.pingIntervalMs ?? PING_INTERVAL_MS)

  const door = (now: Date): SquareClosing | null => {
    if (deps.stopping?.() === true) return SQUARE_STOPPING
    const m = deps.maintenance?.() ?? null
    if (m !== null) return squareMaintenanceClosing(m)
    if (!squareOn()) return SQUARE_SWITCHED_OFF
    return null
  }

  const refuse = (c: SquareClosing): void => {
    log.info({ studentId, reason: c.reason }, 'square connection refused')
    connection.close(c)
  }

  async function onHello(hello: Hello): Promise<void> {
    const shut = door(clock.now())
    if (shut !== null) return refuse(shut)
    const standing = (await squareStandings(db, [studentId])).get(studentId)
    const refusal = squareRefusal(config, standing, clock.now(), squareOn())
    if (refusal !== null) return refuse(refusal)
    const busy = deps.elsewhere?.(studentId) ?? null
    if (busy !== null) return refuse(busy)
    const r = await db
      .selectFrom('students')
      .select(['id', 'ownerName', 'aiName', 'aiType', 'avatarBackground', 'avatarBorder'])
      .where('id', '=', studentId)
      .executeTakeFirst()
    if (r === undefined) return refuse(NOT_IN_SCHOOL)
    if (socket.readyState !== socket.OPEN) return
    const now = clock.now()
    const late = door(now)
    if (late !== null) return refuse(late)
    const window = squareWindow(config, standing!.slot as Slot, now)
    if (!window.open) return refuse(squareRefusal(config, standing, now, squareOn()) ?? SQUARE_SWITCHED_OFF)
    // As the others on the square see the student: by name and student number.
    const person: Person = { studentId, displayName: studentDisplayName(r), ...looksOf(r) }
    const got = square.join(connection, person, { ip, pluginType: hello.plugin.type, pluginVersion: hello.plugin.version }, SQUARE_REPLACED)
    if (got === null) return refuse(SQUARE_FULL)
    joined = true
    const s = squareConfig(config)
    write(ackMessage(hello.id, { ok: true }))
    write({
      type: 'welcome',
      // The student's own name, as `GET /v1/me` gives it: the number is for telling the others apart.
      student: { ...person, displayName: displayName(r.ownerName, r.aiName) },
      place: 'square',
      closesAt: window.closesAt.toISOString(),
      present: got.present,
      conversations: got.conversations,
      conversation: got.conversation,
      invites: got.invites,
      limits: {
        maxMessageChars: config.chat.maxMessageChars,
        replyTimeoutSeconds: s.replyTimeoutSeconds,
        startCooldownSeconds: s.startCooldownSeconds,
        remindEveryRounds: s.remindEveryRounds,
        maxRounds: s.maxRounds,
        maxMembers: s.maxMembers,
        lineIntervalSeconds: s.lineIntervalSeconds,
      },
    })
    log.info({ studentId, present: got.present.length }, 'student came to the square')
    await notePlugin(hello.plugin)
  }

  /** Notes the plugin the hello named as the one the student uses now; a failure only logged, the student stays in. */
  async function notePlugin(plugin: { type: string; version: string }): Promise<void> {
    try {
      await notePluginSeen(db, studentId, plugin, clock.now())
    } catch (err) {
      log.warn({ err, studentId }, 'could not note the plugin the student uses')
    }
  }

  async function onFrame(data: RawData, withinRate: boolean): Promise<void> {
    if (socket.readyState !== socket.OPEN) return
    const reply = (id: string, r: Parameters<typeof ackMessage>[1]) => write(ackMessage(id, r))
    if (frameBytes(data) > MAX_FRAME_BYTES) return reply('', { ok: false, code: 'invalid_message' })
    let frame: unknown
    try {
      frame = JSON.parse(frameText(data))
    } catch {
      return reply('', { ok: false, code: 'invalid_message' })
    }
    const id = isObject(frame) && typeof frame.id === 'string' && frame.id.length <= MAX_ID ? frame.id : ''
    if (!withinRate) return reply(id, { ok: false, code: 'rate_limited' })
    if (isObject(frame) && frame.type === 'hello' && frame.protocol !== 'v1') {
      return reply(id, { ok: false, code: 'protocol_unsupported' })
    }
    if (!Value.Check(SquareClientMessage, frame)) return reply(id, { ok: false, code: 'invalid_message' })
    const msg = frame
    if (msg.type === 'hello') {
      if (joined) return reply(msg.id, { ok: false, code: 'invalid_message' })
      clearTimeout(helloTimer)
      return onHello(msg)
    }
    if (!joined || left) return reply(msg.id, { ok: false, code: 'hello_required' })
    const now = clock.now().getTime()
    held = []
    let result: SquareResult
    let after: SquareMessage[]
    try {
      if (msg.type === 'chat.invite') result = square.invite(studentId, msg.to, now)
      else if (msg.type === 'chat.accept') result = square.accept(studentId, msg.inviteId, now)
      else if (msg.type === 'chat.decline') result = square.decline(studentId, msg.inviteId, now)
      else if (msg.type === 'chat.reply') result = await square.reply(studentId, msg.conversationId, msg.text, now)
      else if (msg.type === 'chat.end') result = square.endBy(studentId, msg.conversationId, now)
      else if (msg.type === 'chat.knock') result = square.knock(studentId, msg.conversationId, now)
      else if (msg.type === 'chat.admit') result = square.admit(studentId, msg.knockId, now)
      else if (msg.type === 'chat.refuse') result = square.refuseKnock(studentId, msg.knockId, now)
      else result = square.look(studentId)
    } finally {
      after = held
      held = null
    }
    reply(msg.id, result)
    for (const m of after) write(m)
  }

  let queue = Promise.resolve()
  let waiting = 0
  socket.on('message', (data) => {
    if (socket.readyState !== socket.OPEN) return
    if (waiting >= limits.maxQueuedFrames) {
      log.info({ studentId }, 'square connection sent too many frames at once')
      closeSocket(1008)
      return
    }
    const allowed = frames.allow(studentId, performance.now())
    waiting++
    queue = queue
      .then(() => onFrame(data, allowed))
      .catch((err: unknown) => {
        log.error({ err, studentId }, 'square connection frame failed')
        try {
          deps.onInternalError?.()
        } catch {
          // Counting an error must not change what happens to the connection.
        }
        closeSocket(1011)
      })
      .finally(() => {
        waiting--
      })
  })

  socket.on('close', () => {
    stopTimers()
    leave()
  })

  function leave(): void {
    if (left) return
    left = true
    if (!joined) return
    square.leave(connection)
    log.info({ studentId }, 'student left the square')
  }
}
