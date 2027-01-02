import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { closeSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"

import { findDirective, splitAnswers } from "../agents/directives.ts"

/** State of a conversation on disk, where another process of the fake agent finds it. */
export interface Conversation {
  id: string
  cwd: string
  turns: number
  model?: string
  effort?: string
  /** Messages that OpenCode returns and keeps updating. */
  history?: object[]
  /** What the conversation last ran with; only Codex restores it. */
  hasFullAccess?: boolean
  /** What the model of an isolated session is told; such a conversation stays in the process. */
  isolatedPrompt?: string | undefined
  /** The approval reviewer selected for the last turn; only Codex restores it. */
  reviewer?: string
}

function getPath(id: string): string {
  return join(process.env.FAKE_STATE ?? "", `${id}.json`)
}

/** Isolated conversations by ID. */
const unsavedConversations = new Map<string, Conversation>()

/** Reads a conversation of any process of the fake agent, or an isolated one of this process. */
export function loadConversation(id: string): Conversation | undefined {
  const unsaved = unsavedConversations.get(id)
  if (unsaved) return unsaved
  const path = getPath(id)
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Conversation) : undefined
}

/** Saves a conversation for other processes, unless it is isolated. */
export function saveConversation(conversation: Conversation): void {
  if (conversation.isolatedPrompt !== undefined) {
    unsavedConversations.set(conversation.id, conversation)
    return
  }
  writeFileSync(getPath(conversation.id), JSON.stringify(conversation))
}

/** A sandboxed command runs, but cannot write. */
export type CommandAccess = "allow" | "sandbox" | "deny"

/** How a fake agent reports a turn in its own protocol. */
export interface TurnCallbacks {
  signal: AbortSignal
  /** Reports a part of the message with this number. */
  onText(message: number, text: string): void
  /** Reports the tool call, asks for the approval if needed, and tells how the command may run. */
  onToolStart(command: string): Promise<CommandAccess>
  onToolEnd(output: string, isError: boolean): void
  /** Reports that the request to the model has failed and will be repeated. */
  onRetry(): void
}

/** How a turn ended. */
export type TurnEnd =
  | {
      status: "completed"
      messages: string[]
      /** The last message calls a tool, and none follows it. */ endsWithTool?: boolean
    }
  | {
      status: "interrupted"
      /** The model has not answered, and the agent was repeating the request. */ isRetrying?: boolean
    }
  | { status: "unauthorized" }

/** Plays one turn as the prompt directs. */
export async function playTurn(
  conversation: Conversation,
  prompt: string,
  callbacks: TurnCallbacks,
): Promise<TurnEnd> {
  conversation.turns += 1
  saveConversation(conversation)
  const { name = "", argument = "" } = findDirective(prompt) ?? {}
  const { onText, onToolStart, onToolEnd, onRetry, signal } = callbacks

  switch (name) {
    case "SETTINGS":
      return answer(
        0,
        `${conversation.model?.split("/").at(-1)} ${conversation.effort}`,
        [],
        onText,
      )
    case "CONTEXT": {
      const { isolatedPrompt } = conversation
      const canaries = isolatedPrompt?.match(/CANARY_[A-Z_]+/g)?.join(" ") ?? "none"
      const tools = isolatedPrompt === undefined ? "shell" : "none"
      return answer(0, `tools: ${tools}; canaries: ${canaries}`, [], onText)
    }
    case "INSTRUCTIONS":
      return answer(
        0,
        conversation.isolatedPrompt ?? "You are a coding agent. ".repeat(9),
        [],
        onText,
      )
    case "JSON":
      return answer(0, splitAnswers(argument).at(-1) as string, [], onText)
    case "FAIL_AUTH":
      return { status: "unauthorized" }
    case "RUN": {
      onText(0, "let me run it")
      if (conversation.isolatedPrompt !== undefined)
        return answer(1, "tool said: no such tool", ["let me run it"], onText)
      const access = await onToolStart(argument)
      // Tests write only with `touch`.
      const command = access === "sandbox" ? `touch() { return 1; }; ${argument}` : argument
      const output =
        access === "deny"
          ? "denied"
          : spawnSync("/bin/sh", ["-c", command], { encoding: "utf8" }).stdout
      onToolEnd(output, access === "deny")
      return answer(1, `tool said: ${output}`, ["let me run it"], onText)
    }
    case "END_WITH_TOOL":
      onText(0, "let me run it")
      await onToolStart(argument)
      onToolEnd("", false)
      return { status: "completed", messages: ["let me run it"], endsWithTool: true }
    case "STALL":
      onText(0, "answer #")
      await delay(30_000, undefined, { signal }).catch(() => {})
      return { status: "interrupted" }
    case "FAIL_REQUESTS":
      onRetry()
      await delay(30_000, undefined, { signal }).catch(() => {})
      return { status: "interrupted", isRetrying: true }
    case "FINISH_ON_SIGTERM": {
      const terminated = once(process, "SIGTERM")
      onText(0, "almost ")
      await terminated
      return { status: "completed", messages: ["almost done"] }
    }
    case "STALL_IN_TOOL":
      onText(0, "let me run it")
      await onToolStart(argument)
      await delay(30_000, undefined, { signal }).catch(() => {})
      return { status: "completed", messages: ["let me run it"], endsWithTool: true }
    case "FINISH_ON_INTERRUPT":
      onText(0, "almost ")
      await delay(30_000, undefined, { signal }).catch(() => {})
      return { status: "completed", messages: ["almost done"] }
    case "IGNORE_SIGNALS":
      process.on("SIGTERM", () => {})
      onText(0, "stuck")
      await delay(30_000)
      return { status: "interrupted" }
    case "CLOSE_OUTPUT":
      onText(0, "last words")
      closeSync(1)
      await delay(30_000)
      return { status: "interrupted" }
    case "CRASH":
      onText(0, "about to crash")
      process.stderr.write("fatal: out of luck\n")
      await delay(50)
      process.exit(3)
      break
    case "LEAVE_CHILDREN": {
      // One child stays in the process group, and the other one leaves it, as shells of agents do.
      const children = [false, true].map(detached =>
        spawn("sleep", ["300"], { detached, stdio: "inherit" }),
      )
      return answer(0, children.map(({ pid }) => pid).join(" "), [], onText)
    }
    case "NOISE":
      process.stdout.write("Update available!\n{not json}\n")
      return answer(0, "line\u2028separator, \u{1f680}\n", [], onText)
  }
  return answer(0, `answer #${conversation.turns} ${argument}`.trim(), [], onText)
}

function answer(
  message: number,
  text: string,
  previous: string[],
  onText: TurnCallbacks["onText"],
): TurnEnd {
  for (const part of text.match(/.{1,8}/gsu) ?? []) onText(message, part)
  return { status: "completed", messages: [...previous, text] }
}

/** Rewrites the directives about a schema, which a model without one cannot follow. */
export function resolveSchema(prompt: string, schema: object | undefined): string {
  return schema
    ? prompt.replace(/DO:SCHEMA/, () => `DO:JSON ${JSON.stringify({ schema })}`)
    : prompt.replace(/DO:(JSON|SCHEMA).*/, "DO:SAY no schema")
}

/** Whether the agent acts as a version that does not know how to run an isolated session. */
export const isOldVersion = process.env.FAKE_VERSION === "old"

/** Reads JSON lines from stdin and exits at its end, as the agents do. */
export function readMessages(onMessage: (message: any) => void): void {
  let buffer = ""
  process.stdin.setEncoding("utf8")
  process.stdin.on("data", chunk => {
    const lines = (buffer + chunk).split("\n")
    buffer = lines.pop() ?? ""
    for (const line of lines) onMessage(JSON.parse(line))
  })
  process.stdin.on("end", () => process.exit(0))
}

/** Writes a JSON line in pieces that break it, and its characters, at awkward places. */
export function writeMessage(message: object): void {
  const line = Buffer.from(`${JSON.stringify(message)}\n`)
  const middle = Math.max(1, line.findIndex(byte => byte > 0x7f) + 1)
  process.stdout.write(line.subarray(0, middle))
  process.stdout.write(line.subarray(middle))
}
