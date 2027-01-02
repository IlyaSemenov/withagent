// Fake APIs of model providers, for running the real agents without accounts and without spending tokens.

import { createServer, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { setTimeout as delay } from "node:timers/promises"

import { findDirective, splitAnswers } from "./directives.ts"

const STALL_MS = 30_000

/** What the fake model writes in reply to one request. */
interface Reply {
  text: string
  command?: string
  /** The text is a structured answer, for which Claude Code gives the model a tool. */
  isStructured?: boolean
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
  /** Number of requests to the model. */
  readonly replies: number
  close(): void
}

/** Starts a server with the APIs of all providers on a free port; with a key, it rejects the requests that do not have it. */
export async function startModelServer(key?: string): Promise<ModelServer> {
  let replies = 0
  const server = createServer(async (request, response) => {
    // Codex first tries a WebSocket; after this status, it goes on to HTTP at once.
    if (request.headers.upgrade !== undefined) {
      response.writeHead(426).end()
      return
    }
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
    replies += 1
    const isAuthorized = key === undefined || request.headers.authorization === `Bearer ${key}`
    const reply = isAuthorized
      ? createReply({
          ...api.read(body),
          settings: `${body.model} ${api.readEffort(body)}`,
          context: describeContext(body),
          instructions: readInstructions(body),
          schema: api.readSchema(body),
        })
      : (errorReplies.FAIL_AUTH as ErrorReply)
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
    get replies() {
      return replies
    },
    close() {
      server.closeAllConnections()
      server.close()
    },
  }
}

interface Conversation {
  /** Output of the tool, when the request continues a turn after it. */
  toolOutput: string | undefined
  /** The last prompt with a directive, and the user messages after it; agents add context to the prompt in messages of their own. */
  prompt: string
  /** Number of prompts in the conversation. */
  turns: number
  /** Number of replies that the model has already given to the last prompt. */
  replies: number
}

/** Lists the names of the tools that the model is offered, and the words that start with `CANARY_` anywhere in the request. */
function describeContext(body: any): string {
  const tools = (body.tools ?? []).map((tool: any) => tool.function?.name ?? tool.name ?? tool.type)
  const canaries = new Set(JSON.stringify(body).match(/CANARY_[A-Z_]+/g))
  return `tools: ${tools.join(" ") || "none"}; canaries: ${[...canaries].sort().join(" ") || "none"}`
}

/** Reads what the model is told outside the messages of the user, wherever the API has it. */
function readInstructions({ system, instructions, messages, input }: any): string {
  const rest = [...(messages ?? []), ...(Array.isArray(input) ? input : [])]
    .filter(({ role }) => role === "system" || role === "developer")
    .map(({ content }) => readContent(content))
  return [readContent(system), instructions ?? "", ...rest].join("\n")
}

function createReply({
  toolOutput,
  prompt,
  turns,
  replies,
  settings,
  context,
  instructions,
  schema,
}: Conversation & {
  settings: string
  context: string
  instructions: string
  schema: object | undefined
}): Reply | ErrorReply {
  const directive = findDirective(prompt)
  if (directive?.name === "JSON") {
    if (!schema) return { text: "no schema" }
    const answers = splitAnswers(directive.argument)
    return { text: answers[Math.min(replies, answers.length - 1)] as string, isStructured: true }
  }
  if (directive?.name === "SCHEMA")
    return { text: JSON.stringify({ schema }), isStructured: schema !== undefined }
  if (toolOutput !== undefined) return { text: `tool said: ${toolOutput}` }
  const error = directive && errorReplies[directive.name]
  if (error) return error
  if (directive?.name === "SETTINGS") return { text: settings }
  if (directive?.name === "CONTEXT") return { text: context }
  if (directive?.name === "INSTRUCTIONS") return { text: instructions }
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
  const lastPrompt = userTexts.findLastIndex(text => findDirective(text))
  return {
    toolOutput,
    // A reply to a tool call or to a remark of the agent still answers the last prompt.
    prompt: userTexts.slice(Math.min(lastPrompt, lastAnswer + 1)).join("\n"),
    turns: userTexts.filter(text => findDirective(text)).length,
    replies: messages.slice(lastPrompt + 1).filter(({ role }) => role === "assistant").length,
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

/** The tool through which Claude Code gets a structured answer. */
const OUTPUT_TOOL = "StructuredOutput"

const anthropicMessages = {
  readEffort: (body: any): unknown => body.output_config?.effort,

  readSchema: ({ tools = [] }: any): object | undefined =>
    tools.find(({ name }: any) => name === OUTPUT_TOOL)?.input_schema,

  read({ messages }: any): Conversation {
    const results = messages.at(-1).content
    const result = Array.isArray(results)
      ? results.find(({ type }) => type === "tool_result")
      : undefined
    return readConversation(messages, result && readContent(result.content))
  },

  async write(response: ServerResponse, reply: Reply, { model }: any) {
    const usesOutputTool = reply.isStructured === true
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
    await writeText(usesOutputTool ? { text: "let me answer" } : reply, text =>
      writeEvent(response, "content_block_delta", {
        index: 0,
        delta: { type: "text_delta", text },
      }),
    )
    writeEvent(response, "content_block_stop", { index: 0 })
    const usesTool = usesOutputTool || reply.command !== undefined
    if (usesTool) {
      const [name, input] = usesOutputTool
        ? [OUTPUT_TOOL, reply.text]
        : ["Bash", JSON.stringify({ command: reply.command, description: "Run the test command" })]
      writeEvent(response, "content_block_start", {
        index: 1,
        content_block: { type: "tool_use", id: createId("toolu"), name, input: {} },
      })
      writeEvent(response, "content_block_delta", {
        index: 1,
        delta: { type: "input_json_delta", partial_json: input },
      })
      writeEvent(response, "content_block_stop", { index: 1 })
    }
    const stopReason = usesTool ? "tool_use" : "end_turn"
    writeEvent(response, "message_delta", {
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: { output_tokens: 7 },
    })
    writeEvent(response, "message_stop", {})
  },
}

const openaiResponses = {
  readEffort: (body: any): unknown => body.reasoning?.effort,

  readSchema: ({ text }: any): object | undefined =>
    text?.format?.type === "json_schema" && text.format.strict ? text.format.schema : undefined,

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

  readSchema: () => undefined,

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
      const args = JSON.stringify({ command: reply.command, description: "Run the test command" })
      const call = { name: "bash", arguments: args }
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
