import { randomUUID } from "node:crypto"
import { appendFileSync, closeSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { parseArgs } from "node:util"

import {
  type Conversation,
  isOldVersion,
  loadConversation,
  playTurn,
  readMessages,
  writeMessage,
} from "./conversation.ts"

const usage = { input: 6, output: 7, cacheRead: 3, cacheWrite: 1 }

const isolationFlags = [
  "no-tools",
  "no-session",
  "no-extensions",
  "no-mcp",
  "no-skills",
  "no-prompt-templates",
  "no-context-files",
  "no-approve",
]

/** Whether the settings have packages, for which pi runs a command whatever the flags are. */
function hasPackages(): boolean {
  const directory = process.env.PI_CODING_AGENT_DIR
  if (directory === undefined) return true
  return "packages" in JSON.parse(readFileSync(join(directory, "settings.json"), "utf8"))
}

/** Acts as `pi --mode rpc`. */
export function runPi(args: string[]): void {
  const { values } = parseArgs({
    args,
    strict: false,
    options: {
      session: { type: "string" },
      model: { type: "string" },
      thinking: { type: "string" },
      "system-prompt": { type: "string" },
      "append-system-prompt": { type: "string" },
    },
  })
  if (isOldVersion && values["no-mcp"]) return fail("Error: Unknown option: --no-mcp", 1)
  // Without any of these, something of the user would reach the model, or the conversation would be saved.
  const isIsolated =
    isolationFlags.every(name => values[name] === true) &&
    values["append-system-prompt"] === "" &&
    !hasPackages() &&
    values["system-prompt"] !== ""
  const isolatedPrompt = isIsolated ? (values["system-prompt"] as string) : undefined
  const settings = {
    model: values.model as string,
    effort: values.thinking as string,
    isolatedPrompt,
  }
  let conversation = { ...openConversation(values.session as string | undefined), ...settings }
  const switchConversation = () => {
    conversation = { ...openConversation(undefined), ...settings }
  }
  let asksWithNextState = false
  let onStateReported: (() => void) | undefined
  let abort: AbortController | undefined
  const dialogs = new Map<string, () => void>()

  readMessages(async message => {
    if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, `${message.type}\n`)
    if (message.type === "get_state") {
      const sessionId = process.env.FAKE_SESSION_ID === "missing" ? undefined : conversation.id
      if (asksWithNextState) {
        // Writes both lines at once, so that they arrive together.
        const dialog = { type: "extension_ui_request", id: "-", method: "confirm", title: "Now?" }
        const state = { id: message.id, type: "response", success: true, data: { sessionId } }
        process.stdout.write(`${JSON.stringify(state)}\n${JSON.stringify(dialog)}\n`)
        return
      }
      const data = { sessionId, messageCount: conversation.turns * 2 }
      writeMessage({ id: message.id, type: "response", command: "get_state", success: true, data })
      onStateReported?.()
    }
    if (message.type === "abort") abort?.abort()
    if (message.type === "extension_ui_response") dialogs.get(message.id)?.()
    if (message.type !== "prompt") return

    const respond = (data: object) =>
      writeMessage({ id: message.id, type: "response", command: "prompt", success: true, data })
    if (message.message === "/switch") switchConversation()
    if (["/handled", "/switch"].includes(message.message))
      return respond({ disposition: "handled" })
    if (message.message.includes("SWITCH_AFTER_TURN")) onStateReported = switchConversation
    if (message.message.includes("DIALOG_AFTER_TURN"))
      onStateReported = () => (asksWithNextState = true)
    respond({ disposition: "started" })
    writeMessage({ type: "agent_start" })
    if (message.message.startsWith("DIALOG ")) {
      const id = randomUUID()
      const answered = Promise.withResolvers<void>()
      dialogs.set(id, answered.resolve)
      writeMessage({ type: "extension_ui_request", id, method: "confirm", title: "Proceed?" })
      await answered.promise
    }
    abort = new AbortController()
    let currentMessage = -1
    const callId = randomUUID()
    const end = await playTurn(conversation, message.message, {
      signal: abort.signal,
      onText(number, delta) {
        if (number !== currentMessage)
          writeMessage({ type: "message_start", message: { role: "assistant" } })
        currentMessage = number
        writeMessage({
          type: "message_update",
          usage,
          assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta },
        })
      },
      async onToolStart(command) {
        writeMessage({
          type: "tool_execution_start",
          toolCallId: callId,
          toolName: "bash",
          args: { command },
        })
        return "allow"
      },
      onRetry() {
        const retry = { attempt: 1, maxAttempts: 3, errorMessage: "503: The server is down" }
        writeMessage({ type: "auto_retry_start", ...retry })
      },
      onToolEnd(output, isError) {
        const result = { content: [{ type: "text", text: output }] }
        writeMessage({
          type: "tool_execution_end",
          toolCallId: callId,
          toolName: "bash",
          result,
          isError,
        })
      },
    })
    if (message.message.includes("SWITCH_IN_TURN")) switchConversation()
    const writeAnswer = (content: object[], stopReason: string, errorMessage?: string) =>
      writeMessage({
        type: "message_end",
        message: { role: "assistant", content, usage, stopReason, errorMessage },
      })
    if (end.status === "completed")
      for (const text of end.messages)
        writeAnswer([{ type: "text", text }], end.endsWithTool ? "toolUse" : "stop")
    else if (end.status === "interrupted") writeAnswer([], "aborted", "Request was aborted")
    else writeAnswer([], "error", '401: {"message":"Incorrect API key"}')
    writeMessage({ type: "agent_end", messages: [], willRetry: false })
    // A turn interrupted in a tool may have no message with `stopReason: "aborted"`.
    const isAborted =
      end.status === "interrupted" ||
      (end.status === "completed" && end.endsWithTool === true && abort.signal.aborted)
    writeMessage({ type: "agent_settled", aborted: isAborted })
    if (message.message.includes("EXIT_AFTER_TURN")) process.exit(0)
    if (message.message.includes("CLOSE_OUTPUT_AFTER_TURN")) {
      closeSync(1)
      // The reply to the next request has nowhere to go.
      process.stdout.write = () => true
    }
  })
}

function openConversation(id: string | undefined): Conversation {
  if (id === undefined) return { id: randomUUID(), cwd: process.cwd(), turns: 0 }
  // pi also accepts a part of the ID.
  const file = readdirSync(process.env.FAKE_STATE ?? "").find(
    name => name.startsWith(id) && name.endsWith(".json"),
  )
  const conversation = file && loadConversation(file.slice(0, -".json".length))
  if (!conversation) return fail(`No session found matching '${id}'`, 1)
  if (conversation.cwd !== process.cwd())
    return fail(`Session found in different project: ${conversation.cwd}`, 0)
  return conversation
}

function fail(message: string, exitCode: number): never {
  process.stderr.write(`${message}\n`)
  process.exit(exitCode)
}
