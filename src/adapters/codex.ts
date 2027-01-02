import packageJson from "../../package.json" with { type: "json" }
import type {
  AdapterOptions,
  Connection,
  CreateAdapter,
  Turn,
  TurnHost,
  TurnOutcome,
} from "../adapter.ts"
import { Failure } from "../error.ts"
import { type JsonObject, parseJsonObject } from "../json.ts"
import type { AgentProcess } from "../process/agent-process.ts"
import type { PermissionDecision, TokenUsage } from "../types.ts"

/** Drives `codex app-server` over JSON-RPC, one process per session. */
export const createCodexAdapter: CreateAdapter = options => {
  const pendingRequests = new Map<number, PromiseWithResolvers<JsonObject>>()
  let lastRequestId = 0
  let turn: CodexTurn | undefined
  let threadId = options.resume
  // Codex reports the usage of the whole thread, including the turns before a resume.
  let threadTokens = 0

  function request(
    agentProcess: AgentProcess,
    method: string,
    params: JsonObject,
  ): Promise<JsonObject> {
    lastRequestId += 1
    const response = Promise.withResolvers<JsonObject>()
    pendingRequests.set(lastRequestId, response)
    agentProcess.writeJson({ id: lastRequestId, method, params })
    return response.promise
  }

  return {
    command: { command: "codex", args: [...options.nativeArgs, "app-server"] },

    async connect(agentProcess): Promise<Connection> {
      const call = (method: string, params: JsonObject) => request(agentProcess, method, params)
      await call("initialize", {
        clientInfo: { name: packageJson.name, title: null, version: packageJson.version },
        // The isolated threads are an experimental feature of Codex.
        capabilities: options.isolated ? { experimentalApi: true } : null,
      })
      agentProcess.writeJson({ method: "initialized" })
      const permissions = await resolvePermissions(options, call)
      const { id: openedId, modelProvider } = options.isolated
        ? await openIsolatedThread(options, call)
        : await openThread(options, permissions.thread, call)
      // Codex only passes the schema on, and any other provider may ignore it.
      if (options.outputSchema && modelProvider !== "openai")
        throw new Failure(
          "unsupported",
          `Codex cannot enforce \`outputSchema\` with the model provider '${modelProvider}', only with OpenAI.`,
        )
      threadId = openedId

      return {
        sessionId: openedId,
        startTurn(prompt, host) {
          turn = new CodexTurn(openedId, host, call, agentProcess)
          turn.start(prompt, {
            ...permissions.turn,
            effort: options.effort,
            outputSchema: options.outputSchema,
          })
          return turn
        },
        requestExit: () => agentProcess.endInput(),
      }
    },

    onLine(line, agentProcess) {
      const message = parseJsonObject(line)
      if (!message) return agentProcess.addDiagnostics(`${line}\n`)

      if (message.method === undefined) {
        const pending = pendingRequests.get(message.id)
        pendingRequests.delete(message.id)
        if (message.error) pending?.reject(new RpcFailure(message.error))
        else pending?.resolve(message.result)
      } else if (message.id !== undefined) {
        agentProcess.failOnError(
          answerServerRequest(message, turn?.host).then(answer =>
            agentProcess.writeJson({ id: message.id, ...answer }),
          ),
        )
      } else {
        if (message.method === "thread/tokenUsage/updated") {
          const { totalTokens } = message.params.tokenUsage.total
          // Subagents report the usage of their own threads, and the same usage is reported again on a resume and on an interruption.
          if (message.params.threadId !== threadId || totalTokens === threadTokens) return
          threadTokens = totalTokens
        }
        turn?.onNotification(message)
      }
    },
  }
}

class RpcFailure extends Failure {
  readonly rpcCode: number

  constructor(error: JsonObject) {
    super("agent_failed", String(error.message))
    this.rpcCode = error.code
  }
}

type Call = (method: string, params: JsonObject) => Promise<JsonObject>

/**
 * Chooses the permissions of the thread and of its turns.
 * A resumed thread keeps the permissions it last ran with and ignores those of the configuration, so every turn of a resumed thread states them explicitly.
 */
async function resolvePermissions(
  { permissions, hasPermissionHandler, resume, cwd }: AdapterOptions,
  call: Call,
): Promise<{ thread: JsonObject; turn: JsonObject }> {
  if (permissions === "full") {
    return {
      thread: { approvalPolicy: "never", sandbox: "danger-full-access" },
      turn: { approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" } },
    }
  }
  if (permissions === "read-only") {
    // MCP servers run outside the sandbox.
    const { config } = await call("config/read", { cwd, includeLayers: false })
    const servers = Object.keys(config.mcp_servers ?? {})
    return {
      thread: {
        approvalPolicy: "never",
        sandbox: "read-only",
        config: {
          mcp_servers: Object.fromEntries(servers.map(name => [name, { enabled: false }])),
        },
      },
      turn: { approvalPolicy: "never", sandboxPolicy: { type: "readOnly", networkAccess: true } },
    }
  }
  // The configuration can let a model review the approval requests, which would then never reach the handler.
  const reviewer = hasPermissionHandler ? { approvalsReviewer: "user" } : {}
  if (resume === undefined) return { thread: reviewer, turn: {} }
  // Only a new thread tells what the configuration resolves to; an ephemeral one leaves nothing in the history.
  const { approvalPolicy, sandbox, approvalsReviewer } = await call("thread/start", {
    cwd,
    ephemeral: true,
    ...reviewer,
  })
  return { thread: {}, turn: { approvalPolicy, sandboxPolicy: sandbox, approvalsReviewer } }
}

interface OpenedThread {
  id: string
  modelProvider: string
}

async function openThread(
  { resume, cwd, model }: AdapterOptions,
  permissions: JsonObject,
  call: Call,
): Promise<OpenedThread> {
  if (resume === undefined) {
    const { thread, modelProvider } = await call("thread/start", { cwd, model, ...permissions })
    return { id: thread.id, modelProvider }
  }
  try {
    const { thread, modelProvider } = await call("thread/resume", {
      threadId: resume,
      cwd,
      model,
      excludeTurns: true,
      ...permissions,
    })
    if (thread.id === resume) return { id: resume, modelProvider }
  } catch (error) {
    if (error instanceof RpcFailure && isMissingThread(error))
      throw new Failure("session_not_found", error.message, { cause: error })
    throw error
  }
  throw new Failure("session_not_found", `Codex opened another thread instead of '${resume}'.`)
}

/** Starts a thread that lives only in the process and has no tools, MCP servers, hooks, or inherited instructions. */
async function openIsolatedThread(
  { cwd, model, systemPrompt }: AdapterOptions,
  call: Call,
): Promise<OpenedThread> {
  const { thread, modelProvider, isolatedDynamicTools } = await call("thread/start", {
    cwd,
    model,
    ephemeral: true,
    isolatedDynamicTools: true,
    environments: [],
    // Codex requires both, so that it does not take them from the configuration.
    baseInstructions: systemPrompt,
    developerInstructions: "",
  })
  // Versions before 0.179 ignore the option and start an ordinary thread.
  if (isolatedDynamicTools !== true)
    throw new Failure("unsupported", "This version of Codex cannot run an isolated session.")
  return { id: thread.id, modelProvider }
}

/** Codex has no dedicated error code: -32600 stands for any invalid request. */
function isMissingThread({ rpcCode, message }: RpcFailure): boolean {
  return rpcCode === -32600 && /no rollout found|thread not found|invalid thread id/i.test(message)
}

/** Answers every request, since Codex waits for the answer before it continues the turn. */
async function answerServerRequest(
  message: JsonObject,
  host: TurnHost | undefined,
): Promise<JsonObject> {
  const { method, params } = message
  const decide = async (tool: string, description: unknown): Promise<PermissionDecision> =>
    host ? host.decide({ tool, description: String(description ?? tool), raw: message }) : "deny"

  switch (method) {
    case "item/commandExecution/requestApproval":
      return {
        result: {
          decision:
            (await decide("command", params.command ?? params.reason)) === "allow"
              ? "accept"
              : "decline",
        },
      }
    case "item/fileChange/requestApproval":
      return {
        result: {
          decision:
            (await decide("file_change", params.reason ?? params.grantRoot)) === "allow"
              ? "accept"
              : "decline",
        },
      }
    case "item/permissions/requestApproval": {
      const isAllowed = (await decide("permissions", params.reason)) === "allow"
      return { result: { permissions: isAllowed ? params.permissions : {}, scope: "turn" } }
    }
    case "mcpServer/elicitation/request": {
      // Codex asks to approve a tool of an MCP server with a form; another form needs an answer that nobody can give.
      const isApproval = params._meta?.codex_approval_kind !== undefined
      const isAllowed =
        isApproval && (await decide(`mcp:${params.serverName}`, params.message)) === "allow"
      return {
        result: {
          action: isAllowed ? "accept" : "decline",
          content: isAllowed ? {} : null,
          _meta: null,
        },
      }
    }
    case "item/tool/requestUserInput":
      return { result: { answers: {} } }
    default:
      return { error: { code: -32601, message: `withagent does not support '${method}'.` } }
  }
}

class CodexTurn implements Turn {
  readonly host: TurnHost
  readonly outcome: Promise<TurnOutcome>
  readonly #settle: PromiseWithResolvers<TurnOutcome>
  readonly #threadId: string
  readonly #call: Call
  readonly #process: AgentProcess
  readonly #turnId = Promise.withResolvers<string>()
  /** Notifications that came before the ID of the turn. */
  readonly #early: JsonObject[] = []
  readonly #answers: { phase: string | null; text: string }[] = []
  readonly #streamedItems = new Set<string>()
  #usage: TokenUsage | undefined
  #knownTurnId: string | undefined

  constructor(threadId: string, host: TurnHost, call: Call, agentProcess: AgentProcess) {
    this.#process = agentProcess
    this.host = host
    this.#threadId = threadId
    this.#call = call
    this.#settle = Promise.withResolvers()
    this.outcome = this.#settle.promise
  }

  start(prompt: string, overrides: JsonObject): void {
    const input = [{ type: "text", text: prompt, text_elements: [] }]
    const started = this.#call("turn/start", { threadId: this.#threadId, input, ...overrides })
    started.catch(this.#settle.reject)
    this.#process.failOnError(
      // The failure of the request itself ends only the turn.
      started.then(
        ({ turn }) => this.#onStarted(turn.id),
        () => {},
      ),
    )
  }

  interrupt(): void {
    // The turn can be interrupted only by its ID, which Codex may not have reported yet.
    void this.#turnId.promise
      .then(turnId => this.#call("turn/interrupt", { threadId: this.#threadId, turnId }))
      .catch(() => {})
  }

  #addUsage(tokens: JsonObject): void {
    this.#usage = {
      inputTokens: (this.#usage?.inputTokens ?? 0) + tokens.inputTokens,
      outputTokens: (this.#usage?.outputTokens ?? 0) + tokens.outputTokens,
    }
  }

  onNotification(message: JsonObject): void {
    const { method, params } = message
    if (method === "warning" || method === "configWarning") {
      this.host.emit({
        type: "warning",
        message: String(params.message ?? params.summary),
        raw: message,
      })
      return
    }
    if (params?.threadId !== this.#threadId) return
    if (this.#knownTurnId === undefined) {
      this.#early.push(message)
      return
    }
    if (method === "turn/completed" && params.turn.id === this.#knownTurnId)
      this.#onCompleted(params.turn)
    if (!this.#isOwn(params)) return

    switch (method) {
      case "thread/tokenUsage/updated":
        this.#addUsage(params.tokenUsage.last)
        break
      case "item/agentMessage/delta":
        this.#streamedItems.add(params.itemId)
        this.host.emit({ type: "text", messageId: params.itemId, text: params.delta, raw: message })
        break
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta":
        this.host.emit({ type: "reasoning", text: params.delta, raw: message })
        break
      case "item/started":
        this.#onItemStarted(params.item, message)
        break
      case "item/completed":
        this.#onItemCompleted(params.item, message)
        break
      case "error":
        if (params.willRetry)
          this.host.emit({ type: "warning", message: params.error.message, raw: message })
    }
  }

  #onItemStarted(item: JsonObject, raw: JsonObject): void {
    const tool = describeTool(item)
    if (tool)
      this.host.emit({
        type: "tool_start",
        callId: item.id,
        name: tool.name,
        input: tool.input,
        raw,
      })
  }

  #onItemCompleted(item: JsonObject, raw: JsonObject): void {
    if (item.type === "agentMessage") {
      this.#answers.push(item as { phase: string | null; text: string })
      if (!this.#streamedItems.has(item.id))
        this.host.emit({ type: "text", messageId: item.id, text: item.text, raw })
      return
    }
    const tool = describeTool(item)
    if (!tool) return
    const isError =
      item.status === "failed" ||
      item.status === "declined" ||
      item.success === false ||
      (item.exitCode ?? 0) !== 0
    this.host.emit({
      type: "tool_end",
      callId: item.id,
      name: tool.name,
      output: tool.output,
      isError,
      raw,
    })
  }

  #onCompleted(turn: JsonObject): void {
    if (turn.status === "completed") {
      const text = pickFinalAnswer(this.#answers)
      this.#settle.resolve({
        status: "completed",
        sessionId: this.#threadId,
        text,
        usage: this.#usage,
        raw: turn,
      })
    } else if (turn.status === "interrupted") {
      this.#settle.resolve({ status: "interrupted" })
    } else {
      this.#settle.reject(createTurnFailure(turn.error))
    }
  }

  /** Only the reply to the request tells which turn answers the prompt: `turn/started` can announce another one. */
  #onStarted(turnId: unknown): void {
    if (typeof turnId !== "string" || turnId === "") throw new Error("The turn has no ID.")
    this.#knownTurnId = turnId
    this.#turnId.resolve(turnId)
    for (const message of this.#early.splice(0)) this.onNotification(message)
  }

  /** Subagents report their work in threads of their own. */
  #isOwn(params: JsonObject): boolean {
    return params.threadId === this.#threadId && params.turnId === this.#knownTurnId
  }
}

/** Picks the last message that is not commentary; Codex does not tell the phase for every model. */
export function pickFinalAnswer(
  messages: readonly { phase: string | null; text: string }[],
): string {
  const answer =
    messages.findLast(({ phase }) => phase === "final_answer") ??
    messages.findLast(({ phase }) => phase !== "commentary")
  return answer?.text ?? ""
}

/** Classifies the error of a failed turn. */
export function createTurnFailure(error: JsonObject | null): Failure {
  const message = [error?.message ?? "Codex failed the turn.", error?.additionalDetails]
    .filter(Boolean)
    .join("\n")
  const info = error?.codexErrorInfo
  const statuses =
    typeof info === "object" && info !== null
      ? Object.values(info).map(details => (details as JsonObject)?.httpStatusCode)
      : []
  return new Failure(
    info === "unauthorized" || statuses.includes(401) ? "auth_required" : "agent_failed",
    message,
  )
}

function describeTool(
  item: JsonObject,
): { name: string; input: unknown; output: unknown } | undefined {
  switch (item.type) {
    case "commandExecution":
      return {
        name: "command",
        input: { command: item.command, cwd: item.cwd },
        output: item.aggregatedOutput,
      }
    case "fileChange":
      return { name: "file_change", input: item.changes, output: item.status }
    case "mcpToolCall":
      return {
        name: `mcp:${item.server}:${item.tool}`,
        input: item.arguments,
        output: item.error ?? item.result,
      }
    case "dynamicToolCall":
      return { name: item.tool, input: item.arguments, output: item.contentItems }
    case "webSearch":
      return { name: "web_search", input: { query: item.query }, output: item.action ?? null }
    case "collabAgentToolCall":
      return { name: item.tool, input: { prompt: item.prompt }, output: item.agentsStates }
    default:
      return undefined
  }
}
