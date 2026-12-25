import { schoolText } from './clock.js'

// The pictures sent to the school, each with how much of it has come and how fast: counted where the school gets them,
// so it is the file alone, without what the connection adds.

export interface Upload {
  /** The number of the student it is for, `#0044`. */
  student: string
  /** The school's time when it began, and this computer's. */
  schoolTime: string
  at: string
  /** How long the file is, as the browser said; null when it did not. */
  bytes: number | null
  received: number
  /** `coming`; `whole` once all of it is there; `cut` when the browser went away before; `refused` when the school answered before. */
  state: 'coming' | 'whole' | 'cut' | 'refused'
  /** From its beginning until the last of it so far. */
  seconds: number
  /** KB (1024 bytes) of the file a second, over all of that time. */
  kbPerSecond: number
  /** The school's answer, null while there is none. */
  status: number | null
}

const MOST = 500

export class Uploads {
  private uploads: Upload[] = []

  note(now: Date, student: string, bytes: number | null) {
    const upload: Upload = {
      student, schoolTime: schoolText(now), at: new Date().toISOString(), bytes, received: 0, state: 'coming', seconds: 0, kbPerSecond: 0, status: null,
    }
    const from = performance.now()
    this.uploads.push(upload)
    if (this.uploads.length > MOST) this.uploads.shift()
    const end = (state: Upload['state']) => {
      if (upload.state === 'coming') upload.state = state
    }
    return {
      upload,
      came(length: number) {
        if (upload.state !== 'coming') return
        const seconds = (performance.now() - from) / 1000
        upload.received += length
        upload.seconds = Number(seconds.toFixed(1))
        upload.kbPerSecond = Number((upload.received / 1024 / Math.max(seconds, 0.001)).toFixed(2))
      },
      whole: () => end('whole'),
      cut: () => end('cut'),
      answered(status: number) {
        upload.status = status
        end('refused')
      },
    }
  }

  list = () => this.uploads

  clear(): void {
    this.uploads = []
  }
}

/** The student a picture is handed in for; null when the request is something else. */
export function uploadFor(method: string, path: string): string | null {
  const id = method === 'POST' ? /^\/v1\/parent\/students\/([^/]+)\/portraits$/.exec(path)?.[1] : undefined
  if (id === undefined) return null
  return /^\d{1,9}$/.test(id) ? `#${id.padStart(4, '0')}` : id
}
