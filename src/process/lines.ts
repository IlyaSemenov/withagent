const LF = 0x0a
const CR = 0x0d

/**
 * Splits a byte stream into lines at LF only.
 * `node:readline` does not fit: it also splits at U+2028 and U+2029, which are valid inside JSON strings.
 */
export class LineSplitter {
  #pending: Buffer[] = []
  readonly #onLine: (line: string) => void

  constructor(onLine: (line: string) => void) {
    this.#onLine = onLine
  }

  /** Splitting bytes rather than text keeps characters whole: LF never occurs inside a multi-byte UTF-8 sequence. */
  push(chunk: Buffer): void {
    let start = 0
    for (let end = chunk.indexOf(LF); end !== -1; end = chunk.indexOf(LF, start)) {
      this.#pending.push(chunk.subarray(start, end))
      start = end + 1
      this.flush()
    }
    if (start < chunk.length) this.#pending.push(chunk.subarray(start))
  }

  /** Reports the last line when the stream ends without LF. */
  flush(): void {
    if (this.#pending.length === 0) return
    const line = Buffer.concat(this.#pending)
    this.#pending = []
    const end = line.at(-1) === CR ? line.length - 1 : line.length
    if (end > 0) this.#onLine(line.toString("utf8", 0, end))
  }
}
