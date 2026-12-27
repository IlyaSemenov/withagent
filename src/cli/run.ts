import packageJson from "../../package.json" with { type: "json" }
import { AgentError, type AgentEvent, execute, type TurnResult } from "../index.ts"

import { detectFormat, helpText, type OutputFormat, parseCommand, UsageError } from "./arguments.ts"
import { readPrompt } from "./prompt.ts"

const signalExitCodes = { SIGINT: 130, SIGTERM: 143 } as const

/** The reason to cancel the run, which becomes the cause of its error. */
class ReceivedSignal extends Error {
  readonly exitCode: number

  constructor(signal: string, exitCode: number) {
    super(`Received ${signal}.`)
    this.exitCode = exitCode
  }
}

/** Runs the command line and sets the exit code; the process then exits by itself, once everything is released. */
export async function runCli(args: readonly string[]): Promise<void> {
  const format = detectFormat(args)
  const controller = new AbortController()
  const listeners = Object.entries(signalExitCodes).map(([signal, exitCode]) => {
    const listener = () => {
      // The watchdog of the agent's process cleans up after the second signal.
      if (controller.signal.aborted) process.exit(exitCode)
      controller.abort(new ReceivedSignal(signal, exitCode))
    }
    process.on(signal, listener)
    return () => process.off(signal, listener)
  })
  // The reader of the output has gone, such as `head`.
  process.stdout.on("error", () => controller.abort(new Error("The output is closed.")))

  try {
    const command = parseCommand(args)
    if (command === "help") return print(helpText.trimEnd())
    if (command === "version") return print(packageJson.version)
    const startedAt = performance.now()
    const { prompt: argument, timeoutMs, ...options } = command
    const prompt = await readPromptInTime(argument, controller.signal, timeoutMs)
    const remainingMs =
      timeoutMs === undefined ? undefined : timeoutMs - (performance.now() - startedAt)
    if (remainingMs !== undefined && remainingMs <= 0) throw createInputTimeout()
    const result = await execute({
      ...options,
      prompt,
      timeoutMs: remainingMs,
      signal: controller.signal,
      onEvent: event => printEvent(event, format),
    })
    printResult(result, format)
  } catch (error) {
    printError(error, format)
    process.exitCode = getExitCode(error)
  } finally {
    for (const stopListening of listeners) stopListening()
  }
}

/** Reads the prompt within the limits of the run. */
async function readPromptInTime(
  argument: string | undefined,
  signal: AbortSignal,
  timeoutMs: number | undefined,
): Promise<string> {
  const controller = new AbortController()
  const onAbort = () =>
    controller.abort(
      new AgentError("cancelled", "The call was cancelled.", { cause: signal.reason }),
    )
  if (signal.aborted) onAbort()
  signal.addEventListener("abort", onAbort, { once: true })
  const timer =
    timeoutMs === undefined
      ? undefined
      : setTimeout(() => controller.abort(createInputTimeout()), timeoutMs)
  try {
    return await readPrompt(argument, process.stdin, {
      signal: controller.signal,
      warn: printWarning,
    })
  } finally {
    clearTimeout(timer)
    signal.removeEventListener("abort", onAbort)
  }
}

function createInputTimeout(): AgentError {
  return new AgentError("timeout", "The prompt did not come in time.")
}

function getExitCode(error: unknown): number {
  if (error instanceof UsageError) return 2
  if (!(error instanceof AgentError)) return 1
  if (error.code === "invalid_options" || error.code === "unsupported") return 2
  // The agent may have answered or failed in another way despite the signal.
  if (error.cause instanceof ReceivedSignal) return error.cause.exitCode
  return error.code === "timeout" ? 124 : 1
}

function printEvent(event: AgentEvent, format: OutputFormat): void {
  if (format === "jsonl") {
    // Native records repeat the event and can be large.
    const { raw: _, ...ownEvent } = event
    print(JSON.stringify(ownEvent))
  }
  if (event.type === "warning") printWarning(event.message)
  if (event.type === "session" && format === "text") printDiagnostics(`session: ${event.sessionId}`)
}

function printResult(result: TurnResult, format: OutputFormat): void {
  if (format === "text") return print(result.text)
  const { raw: _, ...ownResult } = result
  print(JSON.stringify({ ...(format === "jsonl" && { type: "result" }), ok: true, ...ownResult }))
}

function printError(error: unknown, format: OutputFormat): void {
  const message = error instanceof Error ? error.message : String(error)
  if (format === "text") {
    printDiagnostics(`error: ${message}`)
    if (error instanceof UsageError) printDiagnostics("Run `withagent --help` for usage.")
    if (error instanceof AgentError && error.code === "agent_failed" && error.stderr)
      printDiagnostics(error.stderr)
    return
  }
  const details =
    error instanceof AgentError
      ? {
          code: error.code,
          message,
          agent: error.agent,
          sessionId: error.sessionId,
          partialText: error.partialText,
          stderr: error.stderr,
          exitCode: error.exitCode,
          signal: error.signal,
        }
      : { code: error instanceof UsageError ? "invalid_options" : "agent_failed", message }
  print(
    JSON.stringify({ ...(format === "jsonl" && { type: "result" }), ok: false, error: details }),
  )
}

function printWarning(message: string): void {
  printDiagnostics(`warning: ${message}`)
}

function print(text: string): void {
  process.stdout.write(`${text}\n`)
}

function printDiagnostics(text: string): void {
  process.stderr.write(`${text}\n`)
}
