import { randomBytes } from "node:crypto"
import { mkdir, realpath } from "node:fs/promises"
import { join } from "node:path"

import type {
  AdapterOptions,
  Connection,
  CreateAdapter,
  Turn,
  TurnHost,
  TurnOutcome,
} from "../adapter.ts"
import { Failure } from "../error.ts"
import type { JsonObject } from "../json.ts"
import type { AgentProcess } from "../process/agent-process.ts"
import { LineSplitter } from "../process/lines.ts"
import { createTemporaryDirectory } from "../temporary-directory.ts"
import type { TokenUsage } from "../types.ts"

import { readModelSettings } from "./opencode-config.ts"

const USERNAME = "withagent"
/** How long to wait for the end of a turn after its error, which some failures do not have. */
const ERROR_SETTLE_MS = 1_000
/** The agent of OpenCode that isolated sessions define, because the system prompt belongs to an agent. */
const ISOLATED_AGENT = "withagent"
/** The oldest version that is known to keep a session in memory and to ignore the configuration; older ones may save the conversation silently. */
const MIN_ISOLATED_VERSION = [1, 17] as const

/** Drives a private `opencode serve` on the loopback interface over HTTP, one server per session. */
export const createOpenCodeAdapter: CreateAdapter = async (options, env) => {
  const model = parseModel(options.model)
  const isolation = options.isolated ? await createIsolation(options, env) : undefined
  const password = randomBytes(24).toString("base64url")
  const address = Promise.withResolvers<string>()

  return {
    command: {
      command: "opencode",
      args: ["serve", "--hostname", "127.0.0.1", "--port", "0", ...options.nativeArgs],
      env: {
        ...isolation?.env,
        OPENCODE_SERVER_USERNAME: USERNAME,
        OPENCODE_SERVER_PASSWORD: password,
      },
    },

    async connect(agentProcess): Promise<Connection> {
      const server = new OpenCodeServer(await address.promise, password)
      let turn: OpenCodeTurn | undefined
      const connected = Promise.withResolvers<void>()
      server.subscribe(event => {
        if (event.type === "server.connected") connected.resolve()
        else if (event.type === "permission.asked")
          agentProcess.failOnError(answerPermissionRequest(server, event, turn?.host))
        // The session of a subagent can ask too, and nobody can answer.
        else if (event.type === "question.asked")
          agentProcess.failOnError(server.answer(`/question/${event.properties.id}/reject`))
        else turn?.onEvent(event)
      }, agentProcess)
      await connected.promise
      if (isolation) await checkIsolation(server)

      const sessionId = await openConversation(server, options)
      const history: JsonObject[] =
        options.resume === undefined ? [] : await server.get(`/session/${sessionId}/message`)
      // OpenCode can update earlier messages at any time.
      const knownMessages = new Set<string>(history.map(({ info }) => info.id))
      return {
        sessionId,
        startTurn(prompt, host) {
          turn = new OpenCodeTurn(server, sessionId, host, knownMessages)
          turn.start({
            parts: [{ type: "text", text: prompt }],
            model,
            variant: options.effort,
            ...(isolation && { agent: ISOLATED_AGENT }),
          })
          return turn
        },
        requestExit: () => agentProcess.terminate(),
      }
    },

    onLine(line, agentProcess) {
      const url = /listening on (http:\/\/\S+)/.exec(line)?.[1]
      if (url) address.resolve(url)
      else agentProcess.addDiagnostics(`${line}\n`)
    },

    dispose: isolation?.dispose,
  }
}

/** Prepares the environment of an isolated session, which keeps the model and the providers of the user; the login stays in the data directory of OpenCode, which it does not change. */
async function createIsolation(
  { cwd, systemPrompt }: AdapterOptions,
  env: Record<string, string | undefined>,
): Promise<{ env: Record<string, string | undefined>; dispose: () => Promise<void> }> {
  const modelSettings = await readModelSettings(cwd, env)
  const { path: home, remove } = await createTemporaryDirectory(
    "withagent-opencode",
    async path => {
      // OpenCode would install its plugin package into a writable configuration directory.
      await mkdir(join(path, "opencode"), { mode: 0o555 })
    },
  )
  const config = {
    ...modelSettings.config,
    share: "disabled",
    autoupdate: false,
    snapshot: false,
    permission: { "*": "deny" },
    // OpenCode takes its own prompt for an empty one.
    agent: {
      [ISOLATED_AGENT]: { ...modelSettings.agent, mode: "primary", prompt: systemPrompt || " " },
    },
  }
  return {
    env: {
      XDG_CONFIG_HOME: home,
      // Besides the configuration directory, OpenCode reads `~/.opencode`; unlike `HOME`, this variable does not hide the credentials of cloud providers.
      OPENCODE_TEST_HOME: home,
      OPENCODE_CONFIG: undefined,
      OPENCODE_CONFIG_DIR: undefined,
      OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
      OPENCODE_PERMISSION: undefined,
      OPENCODE_AUTO_SHARE: undefined,
      OPENCODE_DISABLE_PROJECT_CONFIG: "1",
      OPENCODE_DISABLE_CLAUDE_CODE: "1",
      OPENCODE_DISABLE_EXTERNAL_SKILLS: "1",
      OPENCODE_PURE: "1",
      OPENCODE_DB: ":memory:",
    },
    dispose: remove,
  }
}

/** Fails for a version that may not know the environment of an isolated session, and for MCP servers, instructions, and plugins in the configuration, which an organization can add. */
async function checkIsolation(server: OpenCodeServer): Promise<void> {
  const { version } = await server.get("/global/health")
  const [major = 0, minor = 0] = String(version).split(".").map(Number)
  const [minMajor, minMinor] = MIN_ISOLATED_VERSION
  // A version that is not a number does not pass either.
  if (!(major > minMajor || (major === minMajor && minor >= minMinor)))
    throw new Failure(
      "unsupported",
      `OpenCode ${version} cannot run an isolated session: update it to ${MIN_ISOLATED_VERSION.join(".")} or newer.`,
    )
  const config = await server.get("/config")
  const leaked = ["mcp", "instructions", "plugin"].filter(
    name => Object.keys(config[name] ?? {}).length > 0,
  )
  if (leaked.length > 0)
    throw new Failure(
      "unsupported",
      `OpenCode cannot run an isolated session: its configuration still has ${leaked.join(", ")}.`,
    )
}

/** OpenCode accepts the provider and the model separately; the name of a model can contain slashes. */
function parseModel(
  model: string | undefined,
): { providerID: string; modelID: string } | undefined {
  if (model === undefined) return undefined
  const [, providerID, modelID] = /^([^/]+)\/(.+)$/.exec(model) ?? []
  if (!providerID || !modelID)
    throw new Failure(
      "invalid_options",
      `Model '${model}' of OpenCode must have the form 'provider/model'.`,
    )
  return { providerID, modelID }
}

class RequestFailure extends Failure {
  readonly status: number

  constructor(path: string, status: number, body: string) {
    super("agent_failed", `OpenCode answered ${status} to ${path}: ${body.slice(0, 500)}`)
    this.status = status
  }
}

class OpenCodeServer {
  readonly #url: string
  readonly #headers: Record<string, string>

  constructor(url: string, password: string) {
    this.#url = url
    this.#headers = {
      authorization: `Basic ${Buffer.from(`${USERNAME}:${password}`).toString("base64")}`,
      "content-type": "application/json",
    }
  }

  get(path: string): Promise<any> {
    return this.#request(path, { method: "GET" })
  }

  post(path: string, body: JsonObject = {}): Promise<any> {
    return this.#request(path, { method: "POST", body: JSON.stringify(body) })
  }

  /** Answers a request of the agent, which is gone when its turn has been interrupted. */
  async answer(path: string, body?: JsonObject): Promise<void> {
    try {
      await this.post(path, body)
    } catch (error) {
      if (!(error instanceof RequestFailure && error.status === 404)) throw error
    }
  }

  /** Reads the events until the server exits; a stream that breaks earlier fails the process, because the end of a turn would be missed. */
  subscribe(onEvent: (event: JsonObject) => void, agentProcess: AgentProcess): void {
    const abort = new AbortController()
    void agentProcess.exited.then(() => abort.abort())
    const read = async () => {
      const response = await fetch(`${this.#url}/event`, {
        headers: this.#headers,
        signal: abort.signal,
      })
      if (!response.ok || !response.body)
        throw new RequestFailure("/event", response.status, await response.text())
      const lines = new LineSplitter(line => {
        if (line.startsWith("data:")) onEvent(JSON.parse(line.slice("data:".length)) as JsonObject)
      })
      for await (const chunk of response.body) lines.push(Buffer.from(chunk))
    }
    void read()
      .catch((error: unknown) => error)
      .then(cause => {
        if (!abort.signal.aborted)
          agentProcess.fail(
            new Failure("protocol_error", "The event stream of OpenCode ended.", { cause }),
          )
      })
  }

  async #request(path: string, init: RequestInit): Promise<any> {
    const response = await fetch(this.#url + path, { ...init, headers: this.#headers })
    const body = await response.text()
    if (!response.ok) throw new RequestFailure(path, response.status, body)
    return body === "" ? undefined : JSON.parse(body)
  }
}

async function openConversation(
  server: OpenCodeServer,
  { resume, cwd, isolated }: AdapterOptions,
): Promise<string> {
  if (resume === undefined) {
    // Without a title, OpenCode would ask a model for one, which costs tokens and can send the prompt to another provider.
    return (await server.post("/session", isolated ? { title: "withagent" } : {})).id
  }
  let session: JsonObject
  try {
    session = await server.get(`/session/${encodeURIComponent(resume)}`)
  } catch (error) {
    // An ID of a wrong form is a bad request.
    if (error instanceof RequestFailure && (error.status === 404 || error.status === 400)) {
      throw new Failure("session_not_found", `OpenCode has no session '${resume}'.`, {
        cause: error,
      })
    }
    throw error
  }
  // The tools of a session work in its own directory whatever directory the server runs in.
  const directory = await realpath(session.directory).catch(() => session.directory)
  if (session.id !== resume || directory !== cwd) {
    throw new Failure(
      "session_not_found",
      `Session '${resume}' of OpenCode belongs to '${session.directory}', not to '${cwd}'.`,
    )
  }
  return resume
}

async function answerPermissionRequest(
  server: OpenCodeServer,
  event: JsonObject,
  host: TurnHost | undefined,
): Promise<void> {
  const { id, permission, patterns, metadata } = event.properties
  const decision = await host?.decide({
    tool: permission,
    description: String(metadata?.command ?? patterns?.join(", ") ?? permission),
    raw: event,
  })
  // Without a message, a rejection ends the turn in the middle instead of letting the agent answer.
  const answer =
    decision === "allow"
      ? { reply: "once" }
      : { reply: "reject", message: "Permission denied. Continue without this action." }
  await server.answer(`/permission/${id}/reply`, answer)
}

/** What has been reported of a part of a message. */
interface TurnPart {
  type: string
  text: string
  /** Status of a tool call. */
  status?: string
}

class OpenCodeTurn implements Turn {
  readonly host: TurnHost
  readonly outcome: Promise<TurnOutcome>
  readonly #settle: PromiseWithResolvers<TurnOutcome>
  readonly #server: OpenCodeServer
  readonly #sessionId: string
  /** User messages of this turn. */
  readonly #userMessages = new Set<string>()
  /** User messages of the whole conversation. */
  readonly #knownMessages: Set<string>
  readonly #parts = new Map<string, TurnPart>()
  readonly #answers = new Map<string, { info: JsonObject; parts: Map<string, string> }>()

  #failure: Failure | undefined
  #isInterrupted = false

  constructor(
    server: OpenCodeServer,
    sessionId: string,
    host: TurnHost,
    knownMessages: Set<string>,
  ) {
    this.host = host
    this.#server = server
    this.#sessionId = sessionId
    this.#knownMessages = knownMessages
    this.#settle = Promise.withResolvers()
    this.outcome = this.#settle.promise
  }

  start(body: JsonObject): void {
    this.#server.post(`/session/${this.#sessionId}/prompt_async`, body).catch(this.#settle.reject)
  }

  interrupt(): void {
    this.#isInterrupted = true
    void this.#server.post(`/session/${this.#sessionId}/abort`).catch(() => {})
  }

  onEvent(event: JsonObject): void {
    const { type, properties } = event
    if (properties?.sessionID !== this.#sessionId) return
    switch (type) {
      case "message.updated":
        this.#onMessage(properties.info)
        break
      case "message.part.updated":
        this.#onPart(properties.part, event)
        break
      case "message.part.delta":
        if (properties.field === "text" && this.#answers.has(properties.messageID)) {
          this.#emitText(properties.messageID, properties.partID, properties.delta, event)
        }
        break
      case "session.status":
        if (properties.status.type === "retry") {
          this.host.emit({
            type: "warning",
            message: `Request failed, retry ${properties.status.attempt}: ${properties.status.message}`,
            raw: event,
          })
        }
        break
      case "session.error":
        this.#onError(properties.error)
        break
      case "session.idle":
        // An interrupted turn reports idle twice, and the second report can come after the start of the next turn.
        if (this.#userMessages.size > 0) this.#finish()
    }
  }

  #onMessage(info: JsonObject): void {
    if (info.role === "user") {
      if (this.#knownMessages.has(info.id)) return
      // The first new message is the prompt; OpenCode can add more, such as after a compaction.
      this.#knownMessages.add(info.id)
      this.#userMessages.add(info.id)
    } else if (this.#userMessages.has(info.parentID)) {
      const answer = this.#answers.get(info.id)
      if (answer) answer.info = info
      else this.#answers.set(info.id, { info, parts: new Map() })
    }
  }

  #onPart(part: JsonObject, raw: JsonObject): void {
    const answer = this.#answers.get(part.messageID)
    if (!answer) return
    const known: TurnPart = this.#parts.get(part.id) ?? { type: part.type, text: "" }
    this.#parts.set(part.id, known)
    if (part.type === "text" || part.type === "reasoning") {
      if (part.type === "text" && !part.synthetic && !part.ignored)
        answer.parts.set(part.id, part.text)
      // The complete part brings what the deltas have not.
      if (part.text.length > known.text.length && part.text.startsWith(known.text)) {
        this.#emitText(part.messageID, part.id, part.text.slice(known.text.length), raw)
      }
    } else if (part.type === "tool") {
      this.#onTool(part, known, raw)
    }
  }

  #onTool(
    { callID: callId, tool: name, state }: JsonObject,
    known: TurnPart,
    raw: JsonObject,
  ): void {
    if (state.status === "pending" || state.status === known.status) return
    if (known.status === undefined)
      this.host.emit({ type: "tool_start", callId, name, input: state.input, raw })
    if (state.status !== "running") {
      const isError = state.status === "error"
      this.host.emit({
        type: "tool_end",
        callId,
        name,
        output: isError ? state.error : state.output,
        isError,
        raw,
      })
    }
    known.status = state.status
  }

  #emitText(messageId: string, partId: string, text: string, raw: JsonObject): void {
    const part = this.#parts.get(partId)
    if (!part) return
    part.text += text
    this.host.emit(
      part.type === "reasoning"
        ? { type: "reasoning", text, raw }
        : { type: "text", messageId, text, raw },
    )
  }

  #onError(error: JsonObject | undefined): void {
    this.#failure ??= createSessionFailure(error)
    // A turn that fails before it starts, such as for an unknown model, may never report idle.
    setTimeout(() => this.#finish(), ERROR_SETTLE_MS).unref()
  }

  #finish(): void {
    if (this.#failure) {
      if (this.#failure.code === "cancelled") this.#settle.resolve({ status: "interrupted" })
      else this.#settle.reject(this.#failure)
      return
    }
    const answers = [...this.#answers.values()]
    const answer = answers.at(-1)
    // Interrupted while it retries a request, OpenCode reports no error, and only the missing `finish` tells that the model has not answered.
    if (this.#isInterrupted && answer?.info.finish === undefined) {
      this.#settle.resolve({ status: "interrupted" })
      return
    }
    if (!answer) {
      this.#settle.reject(new Failure("agent_failed", "OpenCode ended the turn without an answer."))
      return
    }
    this.#settle.resolve({
      status: "completed",
      sessionId: this.#sessionId,
      text: [...answer.parts.values()].join("\n\n"),
      usage: sumUsage(answers.map(({ info }) => info.tokens)),
      raw: answer.info,
    })
  }
}

function sumUsage(messages: readonly JsonObject[]): TokenUsage {
  return {
    inputTokens: messages.reduce(
      (sum, { input, cache }) => sum + input + cache.read + cache.write,
      0,
    ),
    outputTokens: messages.reduce((sum, { output, reasoning }) => sum + output + reasoning, 0),
  }
}

/** Classifies the error of a session; an interruption gives `cancelled`. */
export function createSessionFailure(error: JsonObject | undefined): Failure {
  const message = String(error?.data?.message ?? error?.name ?? "OpenCode failed the turn.")
  if (error?.name === "MessageAbortedError") return new Failure("cancelled", message)
  const isAuthError = error?.name === "ProviderAuthError" || error?.data?.statusCode === 401
  return new Failure(isAuthError ? "auth_required" : "agent_failed", message)
}
