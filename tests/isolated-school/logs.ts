/** The most a log keeps, in bytes: past it the oldest goes. */
const MOST = 50 * 1024 * 1024

/** What a program writes to its log, word for word, kept to be read and searched. */
export class LogBook {
  private parts: Buffer[] = []
  private size = 0

  write(chunk: string | Uint8Array): void {
    const part = Buffer.from(chunk as Uint8Array)
    this.parts.push(part)
    this.size += part.length
    while (this.size > MOST && this.parts.length > 1) this.size -= this.parts.shift()!.length
  }

  text(): string {
    return Buffer.concat(this.parts).toString('utf8')
  }

  /** The lines with `text` in them, as it is or as JSON writes it: a line break or a quote looks different there. */
  linesWith(text: string): string[] {
    const forms = [text, JSON.stringify(text).slice(1, -1)]
    return this.text().split('\n').filter((line) => forms.some((form) => line.includes(form)))
  }

  clear(): void {
    this.parts = []
    this.size = 0
  }
}
