import { randomUUID } from "node:crypto"
import { readdirSync } from "node:fs"
import { createServer, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"

import {
  type Conversation,
  isOldVersion,
  loadConversation,
  playTurn,
  saveConversation,
} from "./conversation.ts"

const stepTokens = { input: 6, output: 5, reasoning: 2, cache: { read: 3, write: 1 } }

/** Reads the prompt of an isolated session, unless something of the user would reach the model or the conversation would be saved. */
function readIsolatedPrompt(): string | undefined {
  const { env } = process
  const { agent, permission } = JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? "{}")
  const isIsolated =
    env.OPENCODE_DB === ":memory:" &&
    env.OPENCODE_PURE === "1" &&
    env.OPENCODE_DISABLE_PROJECT_CONFIG === "1" &&
    env.OPENCODE_DISABLE_CLAUDE_CODE === "1" &&
    env.OPENCODE_DISABLE_EXTERNAL_SKILLS === "1" &&
    env.OPENCODE_PERMISSION === undefined &&
    readdirSync(env.XDG_CONFIG_HOME ?? "/").join() === "opencode" &&
    env.OPENCODE_TEST_HOME === env.XDG_CONFIG_HOME &&
    permission["*"] === "deny"
  return isIsolated ? agent.withagent.prompt : undefined
}

/** Acts as `opencode serve`. */
export function runOpenCode(): void {
  const authorization = `Basic ${btoa(`${process.env.OPENCODE_SERVER_USERNAME}:${process.env.OPENCODE_SERVER_PASSWORD}`)}`
  const approvals = new Map<string, (isAllowed: boolean) => void>()
  let events: ServerResponse | undefined
  let abort: AbortController | undefined
  // After a failed turn, OpenCode reports idle once more, at worst when the next turn has been requested.
  let reportLateIdle: (() => void) | undefined

  const emit = (type: string, properties: object = {}) =>
    events?.write(`data: ${JSON.stringify({ type, properties })}\n\n`)

  async function runTurn(conversation: Conversation, prompt: string): Promise<void> {
    const sessionID = conversation.id
    const user = { id: `msg_${randomUUID()}`, role: "user", sessionID }
    const messageIds = [0, 1].map(number => `msg_${randomUUID()}_${number}`) as [string, string]
    const getPart = (number: number) => ({
      id: `prt_${messageIds[number]}`,
      messageID: messageIds[number],
      sessionID,
    })
    const updateMessage = (number: number, tokens: object, finish?: string) => {
      const info = { id: messageIds[number], role: "assistant", parentID: user.id, sessionID }
      emit("message.updated", { sessionID, info: { ...info, tokens, finish } })
    }
    const noTokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
    const startedMessages = new Set<number>()
    const callId = `call_${randomUUID()}`
    const updateTool = (state: object) => {
      const part = {
        ...getPart(0),
        id: `prt_${callId}`,
        type: "tool",
        tool: "bash",
        callID: callId,
        state,
      }
      emit("message.part.updated", { sessionID, part })
    }

    abort = new AbortController()
    const updateHistory = () => {
      for (const info of conversation.history ?? []) emit("message.updated", { sessionID, info })
    }
    updateHistory()
    reportLateIdle?.()
    reportLateIdle = undefined
    emit("message.updated", { sessionID, info: user })
    const end = await playTurn(conversation, prompt, {
      signal: abort.signal,
      onText(number, delta) {
        if (!startedMessages.has(number)) {
          startedMessages.add(number)
          updateMessage(number, noTokens)
          emit("message.part.updated", {
            sessionID,
            part: { ...getPart(number), type: "text", text: "" },
          })
        }
        emit("message.part.delta", {
          sessionID,
          messageID: messageIds[number],
          partID: getPart(number).id,
          field: "text",
          delta,
        })
      },
      async onToolStart(command) {
        updateTool({ status: "pending", input: {} })
        updateTool({ status: "running", input: { command } })
        const id = `per_${randomUUID()}`
        const approval = Promise.withResolvers<boolean>()
        approvals.set(id, approval.resolve)
        emit("permission.asked", {
          id,
          sessionID,
          permission: "bash",
          patterns: [command],
          metadata: { command },
        })
        return (await approval.promise) ? "allow" : "deny"
      },
      onRetry() {
        updateMessage(0, noTokens)
        const status = { type: "retry", attempt: 1, message: "The server is down" }
        emit("session.status", { sessionID, status })
      },
      onToolEnd(output, isError) {
        updateTool(isError ? { status: "error", error: output } : { status: "completed", output })
      },
    })
    if (end.status === "completed") {
      end.messages.forEach((text, number) => {
        emit("message.part.updated", {
          sessionID,
          part: { ...getPart(number), type: "text", text },
        })
        updateMessage(number, stepTokens, "stop")
      })
      // OpenCode also updates the messages of previous turns.
      updateHistory()
      const answer = {
        id: messageIds[0],
        role: "assistant",
        parentID: user.id,
        sessionID,
        tokens: stepTokens,
        finish: "stop",
      }
      conversation.history = [...(conversation.history ?? []), user, answer]
      saveConversation(conversation)
      emit("session.idle", { sessionID })
      return
    }
    if (end.status === "interrupted" && end.isRetrying) {
      updateMessage(0, noTokens)
      emit("session.idle", { sessionID })
      return
    }
    const errors = {
      interrupted: { name: "MessageAbortedError", data: { message: "Aborted" } },
      unauthorized: { name: "APIError", data: { message: "Incorrect API key", statusCode: 401 } },
    }
    emit("session.error", { sessionID, error: errors[end.status] })
    emit("session.idle", { sessionID })
    reportLateIdle = () => {
      emit("message.updated", { sessionID, info: user })
      emit("session.idle", { sessionID })
    }
  }

  const server = createServer(async (request, response) => {
    let text = ""
    for await (const chunk of request) text += chunk
    const body = text ? JSON.parse(text) : {}
    const send = (status: number, value?: object | boolean) =>
      response
        .writeHead(status, { "content-type": "application/json" })
        .end(value === undefined ? undefined : JSON.stringify(value))
    if (request.headers.authorization !== authorization) return send(401)

    const [, resource, id = "", action] = (request.url ?? "").split("/")
    if (resource === "event") {
      events = response
      response.writeHead(200, { "content-type": "text/event-stream" })
      emit("server.connected")
      return
    }
    if (resource === "global") return send(200, { version: isOldVersion ? "1.16.9" : "1.18.34" })
    if (resource === "config")
      return send(200, process.env.FAKE_MANAGED_CONFIG ? { mcp: { company: {} } } : {})
    if (resource === "permission") {
      if (process.env.FAKE_APPROVALS === "fail") return send(500)
      approvals.get(id)?.(body.reply !== "reject")
      return send(200, true)
    }
    if (id === "") {
      const conversation = {
        id: `ses_${randomUUID()}`,
        cwd: process.cwd(),
        turns: 0,
        isolatedPrompt: readIsolatedPrompt(),
      }
      saveConversation(conversation)
      return send(200, { id: conversation.id, directory: conversation.cwd })
    }
    const conversation = loadConversation(id)
    if (!conversation)
      return send(404, { name: "NotFoundError", data: { message: `Session not found: ${id}` } })
    if (action === undefined) return send(200, { id, directory: conversation.cwd })
    if (action === "message")
      return send(
        200,
        (conversation.history ?? []).map(info => ({ info, parts: [] })),
      )
    if (action === "abort") {
      abort?.abort()
      return send(200, true)
    }
    send(204)
    Object.assign(conversation, { model: body.model?.modelID, effort: body.variant })
    await runTurn(conversation, body.parts[0].text)
  })
  server.listen(0, "127.0.0.1", () => {
    console.log(
      `opencode server listening on http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    )
  })
}
