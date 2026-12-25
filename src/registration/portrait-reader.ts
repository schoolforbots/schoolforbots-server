import { spawn, type ChildProcess } from 'node:child_process'
import { extname } from 'node:path'
import { constants, setPriority } from 'node:os'
import { fileURLToPath } from 'node:url'
import type { PictureRefusal, WorkerAnswer } from './portrait-worker.js'

// Looks over the pictures parents hand in and makes the files the school keeps of them, each in a process of its own
// (portrait-worker.ts), one at a time: whatever is in a picture, the most it can do is end that process.

/** What was made of a picture: the figure's width over its height, and the files as `portrait_files` has them. */
export interface Picture {
  ratio: number
  files: { size: number; body: Buffer }[]
}
export type PictureResult = Picture | { refused: PictureRefusal }

/** No answer about a picture: its turn did not come in time, or the process reading it ended or took too long. */
export class PictureUnread extends Error {
  override readonly name = 'PictureUnread'
}

export interface PictureReader {
  /** Reads one file when its turn comes. Rejects with a `PictureUnread`. */
  read(file: Buffer): Promise<PictureResult>
  /** Ends the one being read and turns the ones waiting away. */
  close(): void
}

export interface PictureReaderOptions {
  /** How long a file waits for its turn. */
  waitMs?: number
  /** How long one may take. */
  workMs?: number
  /** The program that reads one, for the tests. */
  worker?: URL
  log?: { info(obj: object, msg: string): void; warn(obj: object, msg: string): void }
}

const WAIT_MS = 8_000
const WORK_MS = 15_000
/** More than the largest answer there is. */
const MAX_ANSWER = 1024 * 1024
/** Compiled, or as it is written: Node runs both. */
const WORKER = new URL(`./portrait-worker${extname(import.meta.url)}`, import.meta.url)

export function createPictureReader(opts: PictureReaderOptions = {}): PictureReader {
  const { waitMs = WAIT_MS, workMs = WORK_MS, worker = WORKER, log } = opts
  const waiting: { go(): void; leave(why: string): void }[] = []
  let busy = false
  let closed = false
  let child: ChildProcess | undefined

  /** Resolves when it is this one's turn. */
  function turn(): Promise<void> {
    if (!busy) {
      busy = true
      return Promise.resolve()
    }
    return new Promise((resolve, reject) => {
      const me = {
        go() {
          clearTimeout(timer)
          resolve()
        },
        leave(why: string) {
          clearTimeout(timer)
          waiting.splice(waiting.indexOf(me), 1)
          reject(new PictureUnread(why))
        },
      }
      const timer = setTimeout(() => me.leave('its turn did not come in time'), waitMs)
      waiting.push(me)
    })
  }

  function next(): void {
    const first = waiting.shift()
    if (first === undefined) busy = false
    else first.go()
  }

  function run(file: Buffer): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const started = spawn(process.execPath, ['--max-old-space-size=64', fileURLToPath(worker), String(file.length)], {
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
        // Nothing of the service's own settings. Without the three of glibc's malloc, the memory of the decoded picture
        // is not given back before the next step takes its own.
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          MALLOC_ARENA_MAX: '1',
          MALLOC_MMAP_THRESHOLD_: '131072',
          MALLOC_TRIM_THRESHOLD_: '131072',
        },
      })
      child = started
      let ended: string | undefined
      const end = (why: string) => {
        ended ??= why
        started.kill('SIGKILL')
      }
      const timer = setTimeout(() => end('it took too long'), workMs)
      const out: Buffer[] = []
      let size = 0
      started.stdout.on('data', (chunk: Buffer) => {
        out.push(chunk)
        size += chunk.length
        if (size > MAX_ANSWER) end('its answer was too long')
      })
      // A process that ends before it has read the file closes the pipe; `close` says how it ended.
      started.stdin.on('error', () => undefined)
      started.on('error', () => {
        clearTimeout(timer)
        reject(new PictureUnread('the process did not start'))
      })
      started.on('close', (code, signal) => {
        clearTimeout(timer)
        if (ended !== undefined) reject(new PictureUnread(ended))
        else if (code !== 0) reject(new PictureUnread(`the process ended with ${signal ?? code}`))
        else resolve(Buffer.concat(out))
      })
      try {
        // Behind everything the school does for its students.
        if (started.pid !== undefined) setPriority(started.pid, constants.priority.PRIORITY_BELOW_NORMAL)
      } catch {
        // It has ended already, or the system does not let it: it runs as it is.
      }
      started.stdin.end(file)
    })
  }

  return {
    async read(file) {
      if (closed) throw new PictureUnread('the service is stopping')
      await turn()
      const from = performance.now()
      try {
        const { answer, bodies } = split(await run(file))
        const ms = Math.round(performance.now() - from)
        if ('refused' in answer) {
          log?.info({ ms, peakMb: answer.peakMb, refused: answer.refused }, 'portrait refused')
          return { refused: answer.refused }
        }
        log?.info({ ms, peakMb: answer.peakMb }, 'portrait read')
        return { ratio: answer.ratio, files: answer.files.map(({ size }, i) => ({ size, body: bodies[i]! })) }
      } catch (err) {
        const unread = err instanceof PictureUnread ? err : new PictureUnread('its answer could not be read')
        log?.warn({ ms: Math.round(performance.now() - from), why: unread.message }, 'portrait not read')
        throw unread
      } finally {
        child = undefined
        next()
      }
    },
    close() {
      closed = true
      for (const one of [...waiting]) one.leave('the service is stopping')
      child?.kill('SIGKILL')
    },
  }
}

/** The answer and the files that follow it. */
function split(out: Buffer): { answer: WorkerAnswer; bodies: Buffer[] } {
  let at = 4 + out.readUInt32BE(0)
  const answer = JSON.parse(out.toString('utf8', 4, at)) as WorkerAnswer
  const bodies = 'files' in answer ? answer.files.map(({ bytes }) => out.subarray(at, (at += bytes))) : []
  if (at !== out.length) throw new Error('not as long as it says')
  return { answer, bodies }
}
