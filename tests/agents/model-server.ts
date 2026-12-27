// Fake APIs of model providers, for running the real agents without accounts and without spending tokens.

import { createServer, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { setTimeout as delay } from "node:timers/promises"

import { findDirective } from "./directives.ts"

const STALL_MS = 30_000

/** What the fake model writes in reply to one request. */
interface Reply {
  text: string
  command?: string
  stalls?: boolean
}

/** An HTTP error instead of the reply. */
interface ErrorReply {
  status: number
  type: string
  code: string
  message: string
}

const errorReplies: Record<string, ErrorReply> = {
  FAIL_AUTH: {
    status: 401,
    type: "authentication_error",
    code: "invalid_api_key",
    message: "Incorrect API key",
  },
  FAIL_REQUESTS: {
    status: 503,
    type: "api_error",
    code: "server_error",
    message: "The server is down",
  },
}

/** A running server of the fake model. */
export interface ModelServer {
  url: string
  close(): void
}

/** Starts a server with the APIs of all providers on a free port. */
export async function startModelServer(): Promise<ModelServer> {
  const server = createServer(async (request, response) => {
    let text = ""
    for await (const chunk of request) text += chunk
    const path = (request.url ?? "").split("?")[0] as string
    const body = text.startsWith("{") ? JSON.parse(text) : {}
    const api = Object.hasOwn(apis, path) ? apis[path as keyof typeof apis] : undefined
    if (!api) {
      response
        .writeHead(path.endsWith("/models") ? 200 : 404, { "content-type": "application/json" })
        .end('{"data":[],"models":[]}')
      return
    }
    const reply = createReply({
      ...api.read(body),
      settings: `${body.model} ${api.readEffort(body)}`,
    })
    if ("status" in reply) {
      const { status, ...error } = reply
      response.writeHead(status, { "content-type": "application/json" })
      response.end(JSON.stringify({ type: "error", error }))
      return
    }
    response.writeHead(200, { "content-type": "text/event-stream" })
    await api.write(response, reply, body)
    response.end()
  })
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close() {
      server.closeAllConnections()
      server.close()
    },
  }
}

interface Conversation {
  /** Output of the tool, when the request continues a turn after it. */
  toolOutput: string | undefined
  /** User messages after the last answer; agents add context to the prompt in messages of its own. */
  prompt: string
  /** Number of prompts in the conversation. */
  turns: number
}

function createReply({
  toolOutput,
  prompt,
  turns,
  settings,
}: Conversation & { settings: string }): Reply | ErrorReply {
  if (toolOutput !== undefined) return { text: `tool said: ${toolOutput}` }
  const directive = findDirective(prompt)
  const error = directive && errorReplies[directive.name]
  if (error) return error
  if (directive?.name === "SETTINGS") return { text: settings }
  if (directive?.name === "RUN") return { text: "let me run it", command: directive.argument }
  return {
    text: `answer #${turns} ${directive?.argument ?? ""}`.trim(),
    stalls: directive?.name === "STALL",
  }
}

function readContent(content: any): string {
  return typeof content === "string"
    ? content
    : (content ?? []).map((part: any) => part.text ?? "").join("\n")
}

function readConversation(messages: any[], toolOutput: string | undefined): Conversation {
  const lastAnswer = messages.findLastIndex(({ role }) => role === "assistant")
  const userTexts = messages.map(message =>
    message.role === "user" ? readContent(message.content) : "",
  )
  return {
    toolOutput,
    prompt: userTexts.slice(lastAnswer + 1).join("\n"),
    turns: userTexts.filter(text => findDirective(text)).length,
  }
}

async function writeText(reply: Reply, writeDelta: (text: string) => void): Promise<void> {
  const [start = "", ...rest] = reply.text.match(/.{1,8}/gs) ?? []
  writeDelta(start)
  if (reply.stalls) await delay(STALL_MS, undefined, { ref: false })
  for (const text of rest) writeDelta(text)
}

function writeEvent(response: ServerResponse, type: string, data: object): void {
  response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
}

function createId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`
}

const anthropicMessages = {
  readEffort: (body: any): unknown => body.output_config?.effort,

  read({ messages }: any): Conversation {
    const results = messages.at(-1).content
    const result = Array.isArray(results)
      ? results.find(({ type }) => type === "tool_result")
      : undefined
    return readConversation(messages, result && readContent(result.content))
  },

  async write(response: ServerResponse, reply: Reply, { model }: any) {
    const usage = { input_tokens: 10, output_tokens: 1 }
    const message = {
      id: createId("msg"),
      type: "message",
      role: "assistant",
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage,
    }
    writeEvent(response, "message_start", { message })
    writeEvent(response, "content_block_start", {
      index: 0,
      content_block: { type: "text", text: "" },
    })
    await writeText(reply, text =>
      writeEvent(response, "content_block_delta", {
        index: 0,
        delta: { type: "text_delta", text },
      }),
    )
    writeEvent(response, "content_block_stop", { index: 0 })
    if (reply.command !== undefined) {
      const input = JSON.stringify({ command: reply.command, description: "Run the test command" })
      writeEvent(response, "content_block_start", {
        index: 1,
        content_block: { type: "tool_use", id: createId("toolu"), name: "Bash", input: {} },
      })
      writeEvent(response, "content_block_delta", {
        index: 1,
        delta: { type: "input_json_delta", partial_json: input },
      })
      writeEvent(response, "content_block_stop", { index: 1 })
    }
    const stopReason = reply.command === undefined ? "end_turn" : "tool_use"
    writeEvent(response, "message_delta", {
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: { output_tokens: 7 },
    })
    writeEvent(response, "message_stop", {})
  },
}

const openaiResponses = {
  readEffort: (body: any): unknown => body.reasoning?.effort,

  read({ input }: any): Conversation {
    const last = input.at(-1)
    return readConversation(
      input,
      last.type === "function_call_output" ? readContent(last.output) : undefined,
    )
  },

  async write(response: ServerResponse, reply: Reply, { input }: any) {
    const id = createId("resp")
    writeEvent(response, "response.created", { response: { id } })
    const message = {
      type: "message",
      role: "assistant",
      id: createId("msg"),
      content: [{ type: "output_text", text: reply.text }],
    }
    writeEvent(response, "response.output_item.added", {
      output_index: 0,
      item: { ...message, content: [] },
    })
    await writeText(reply, delta =>
      writeEvent(response, "response.output_text.delta", {
        item_id: message.id,
        output_index: 0,
        content_index: 0,
        delta,
      }),
    )
    writeEvent(response, "response.output_item.done", { output_index: 0, item: message })
    if (reply.command !== undefined) {
      // The model may ask to run a command outside the sandbox unless Codex tells it that nobody approves.
      const canEscalate = !JSON.stringify(input).includes("Approval policy is currently never")
      const escalation = canEscalate
        ? { sandbox_permissions: "require_escalated", justification: "Run the test command" }
        : {}
      const args = JSON.stringify({ cmd: reply.command, ...escalation })
      const call = {
        id: createId("fc"),
        call_id: createId("call"),
        name: "exec_command",
        arguments: args,
      }
      writeEvent(response, "response.output_item.done", {
        output_index: 1,
        item: { type: "function_call", ...call },
      })
    }
    const usage = {
      input_tokens: 10,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens: 7,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 17,
    }
    writeEvent(response, "response.completed", { response: { id, output: [], usage } })
  },
}

const openaiCompletions = {
  readEffort: (body: any): unknown => body.reasoning_effort,

  read({ messages }: any): Conversation {
    const last = messages.at(-1)
    return readConversation(messages, last.role === "tool" ? readContent(last.content) : undefined)
  },

  async write(response: ServerResponse, reply: Reply, { model }: any) {
    const id = createId("chatcmpl")
    const write = (delta: object, finishReason: string | null = null, extra: object = {}) => {
      const choices = [{ index: 0, delta, finish_reason: finishReason }]
      response.write(
        `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 1, model, choices, ...extra })}\n\n`,
      )
    }
    write({ role: "assistant", content: "" })
    await writeText(reply, content => write({ content }))
    if (reply.command !== undefined) {
      const call = {
        name: "bash",
        arguments: JSON.stringify({ command: reply.command, description: "Run the test command" }),
      }
      write({ tool_calls: [{ index: 0, id: createId("call"), type: "function", function: call }] })
    }
    const usage = { prompt_tokens: 10, completion_tokens: 7, total_tokens: 17 }
    write({}, reply.command === undefined ? "stop" : "tool_calls", { usage })
    response.write("data: [DONE]\n\n")
  },
}

const apis = {
  "/v1/messages": anthropicMessages,
  "/v1/responses": openaiResponses,
  "/v1/chat/completions": openaiCompletions,
}
