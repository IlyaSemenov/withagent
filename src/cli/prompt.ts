import type { Readable } from "node:stream"

import { UsageError } from "./arguments.ts"

/** How long to wait before warning about silent stdin when there is a prompt argument: a parent process may leave a pipe open and never write to it, which looks the same as a slow command. */
const STDIN_NOTICE_MS = 3_000

interface ReadOptions {
  /** Stops waiting for the input; the reason of the abort is the error. */
  signal: AbortSignal
  warn: (message: string) => void
}

/** Combines the prompt argument with stdin. */
export async function readPrompt(
  argument: string | undefined,
  stdin: Readable & { isTTY?: boolean },
  options: ReadOptions,
): Promise<string> {
  const input = stdin.isTTY
    ? ""
    : await readInput(stdin, { ...options, isOptional: argument !== undefined })
  if (input.trim() === "") {
    if (argument === undefined || argument.trim() === "")
      throw new UsageError("Pass a prompt as an argument or through stdin.")
    return argument
  }
  return argument === undefined
    ? input
    : `${argument}\n\n<stdin>\n${input}${input.endsWith("\n") ? "" : "\n"}</stdin>`
}

async function readInput(
  stdin: Readable,
  { signal, warn, isOptional }: ReadOptions & { isOptional: boolean },
): Promise<string> {
  const chunks: Buffer[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  signal.throwIfAborted()
  try {
    await new Promise<void>((resolve, reject) => {
      stdin.on("data", (chunk: Buffer) => {
        clearTimeout(timer)
        chunks.push(chunk)
      })
      stdin.once("end", resolve)
      stdin.once("error", reject)
      signal.addEventListener("abort", () => reject(signal.reason as Error), { once: true })
      if (isOptional) {
        timer = setTimeout(
          () => warn("Waiting for stdin. Redirect it from /dev/null to run without it."),
          STDIN_NOTICE_MS,
        )
      }
    })
  } finally {
    clearTimeout(timer)
    // An open pipe would keep the process running.
    stdin.destroy()
  }
  return Buffer.concat(chunks).toString("utf8")
}
