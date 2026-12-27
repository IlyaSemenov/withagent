import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { parseArgs } from "node:util"

import {
  type Conversation,
  loadConversation,
  playTurn,
  readMessages,
  writeMessage,
} from "./conversation.ts"

const usage = {
  input_tokens: 6,
  cache_creation_input_tokens: 1,
  cache_read_input_tokens: 3,
  output_tokens: 7,
}

/** Acts as `claude -p` with stream-json. */
export function runClaude(args: string[]): void {
  const { values } = parseArgs({
    args,
    strict: false,
    options: {
      resume: { type: "string" },
      "session-id": { type: "string" },
      settings: { type: "string" },
      tools: { type: "string" },
      model: { type: "string" },
      effort: { type: "string" },
    },
  })
  const resume = values.resume as string | undefined
  const conversation: Conversation | undefined = resume
    ? loadConversation(resume)
    : { id: values["session-id"] as string, cwd: process.cwd(), turns: 0 }
  if (!conversation) {
    // Claude Code repeats the requested ID, though the conversation does not exist.
    const errors = [`No conversation found with session ID: ${resume}`]
    const failure = {
      subtype: "error_during_execution",
      is_error: true,
      session_id: resume,
      errors,
      startup_failure_reason: "resume_target_not_found",
    }
    writeMessage({ type: "result", ...failure })
    process.exitCode = 1
    return
  }

  Object.assign(conversation, { model: values.model, effort: values.effort })
  const session = { session_id: conversation.id, parent_tool_use_id: null }
  const { sandbox } = JSON.parse((values.settings as string | undefined) ?? "{}")
  // Without any of these, the agent could write.
  const isReadOnly =
    sandbox?.enabled === true &&
    sandbox.failIfUnavailable === true &&
    sandbox.allowUnsandboxedCommands === false &&
    sandbox.filesystem.denyWrite.includes(process.cwd()) &&
    values["strict-mcp-config"] === true &&
    !/Edit|Write/.test((values.tools as string | undefined) ?? "Edit,Write")
  const skipsPermissions = values["dangerously-skip-permissions"] === true
  const approvals = new Map<string, (isAllowed: boolean) => void>()
  let abort: AbortController | undefined

  const writeResult = (result: object) =>
    writeMessage({ type: "result", subtype: "success", is_error: false, ...session, ...result })

  readMessages(async message => {
    if (message.type === "control_response") {
      approvals.get(message.response.request_id)?.(message.response.response?.behavior === "allow")
      return
    }
    if (message.type === "control_request") {
      writeMessage({
        type: "control_response",
        response: { subtype: "success", request_id: message.request_id, response: {} },
      })
      if (message.request.subtype === "interrupt") abort?.abort()
      return
    }

    const prompt: string = message.message.content[0].text
    const writeLifecycle = (state: string) =>
      writeMessage({ type: "command_lifecycle", command_uuid: message.uuid, state, ...session })
    writeLifecycle("queued")
    if (prompt.includes("BACKGROUND_STALL")) {
      abort = new AbortController()
      await once(abort.signal, "abort")
    }
    if (prompt.includes("BACKGROUND")) {
      // A background task of a previous turn has finished, and Claude Code handles it before the prompt.
      const text = "The background task has finished."
      writeMessage({
        type: "assistant",
        message: { id: "msg_background", content: [{ type: "text", text }] },
        ...session,
      })
      const failure = {
        subtype: "error_during_execution",
        is_error: true,
        errors: ["The background turn failed."],
      }
      writeResult(/BACKGROUND_(FAILURE|STALL)/.test(prompt) ? failure : { result: "", usage })
    }
    writeLifecycle("started")

    abort = new AbortController()
    let requests = 1
    let currentMessage = -1
    const callId = `toolu_${randomUUID()}`
    const writeStreamEvent = (event: object) =>
      writeMessage({ type: "stream_event", event, ...session })
    const end = await playTurn(conversation, prompt, {
      signal: abort.signal,
      onText(number, text) {
        if (number !== currentMessage)
          writeStreamEvent({ type: "message_start", message: { id: `msg_${number}` } })
        currentMessage = number
        writeStreamEvent({
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text },
        })
      },
      async onToolStart(command) {
        requests += 1
        const content = [{ type: "tool_use", id: callId, name: "Bash", input: { command } }]
        writeMessage({ type: "assistant", message: { id: "msg_0", content }, ...session })
        if (isReadOnly) return "sandbox"
        if (skipsPermissions) return "allow"
        const requestId = randomUUID()
        const approval = Promise.withResolvers<boolean>()
        approvals.set(requestId, approval.resolve)
        const request = {
          subtype: "can_use_tool",
          tool_name: "Bash",
          input: { command },
          tool_use_id: callId,
        }
        writeMessage({ type: "control_request", request_id: requestId, request })
        return (await approval.promise) ? "allow" : "deny"
      },
      onRetry() {
        const retry = { attempt: 1, max_retries: 10, error_status: 503, error: "server_error" }
        writeMessage({ type: "system", subtype: "api_retry", ...retry, ...session })
      },
      onToolEnd(output, isError) {
        const content = [
          { type: "tool_result", tool_use_id: callId, content: output, is_error: isError },
        ]
        writeMessage({ type: "user", message: { role: "user", content }, ...session })
      },
    })

    if (end.status === "completed") {
      const text = end.messages.at(-1)
      writeMessage({
        type: "assistant",
        message: { id: `msg_${end.messages.length - 1}`, content: [{ type: "text", text }] },
        ...session,
      })
      const total = Object.fromEntries(
        Object.entries(usage).map(([name, tokens]) => [name, tokens * requests]),
      )
      writeResult({ result: text, usage: total })
      writeLifecycle("completed")
    } else if (end.status === "interrupted") {
      writeResult({ subtype: "error_during_execution", is_error: true, errors: [] })
      writeLifecycle("cancelled")
    } else {
      writeMessage({
        type: "assistant",
        error: "authentication_failed",
        message: { id: "msg_0", content: [] },
        ...session,
      })
      writeResult({ is_error: true, result: "Not logged in · Please run /login" })
      writeLifecycle("completed")
    }
  })
}
