import type {
  AdapterOptions,
  Connection,
  CreateAdapter,
  ExitExplanation,
  Turn,
  TurnHost,
  TurnOutcome,
} from "../adapter.ts"
import { Failure } from "../error.ts"
import { type JsonObject, parseJsonObject } from "../json.ts"
import type { AgentProcess } from "../process/agent-process.ts"

const STATE_ID = "state"
const DIALOG_METHODS = ["select", "confirm", "input", "editor"]

/** Drives `pi --mode rpc`, one process per session. */
export const createPiAdapter: CreateAdapter = options => {
  const { resume } = options
  // pi takes such a value for a path, and starts an empty conversation when the file is missing.
  if (resume?.endsWith(".jsonl"))
    throw new Failure("session_not_found", `'${resume}' is a file, not a session ID of pi.`)
  let state = Promise.withResolvers<JsonObject>()
  let turn: PiTurn | undefined

  /** Asks what conversation is open; one request runs at a time. */
  function readState(agentProcess: AgentProcess): Promise<JsonObject> {
    state = Promise.withResolvers()
    agentProcess.writeJson({ id: STATE_ID, type: "get_state" })
    return state.promise
  }

  return {
    command: { command: "pi", args: createArgs(options) },

    async connect(agentProcess): Promise<Connection> {
      const { sessionId, messageCount } = await readState(agentProcess)
      // pi also finds a conversation by a part of its ID.
      if (resume !== undefined && (sessionId !== resume || messageCount === 0)) {
        throw new Failure("session_not_found", `pi has no conversation '${resume}'.`)
      }
      return {
        sessionId,
        startTurn(prompt, host) {
          const readSessionId = async () => (await readState(agentProcess)).sessionId as string
          turn = new PiTurn(agentProcess, sessionId, readSessionId, host)
          turn.start(prompt)
          return turn
        },
        requestExit: () => agentProcess.endInput(),
      }
    },

    onLine(line, agentProcess) {
      const message = parseJsonObject(line)
      if (!message) return agentProcess.addDiagnostics(`${line}\n`)

      if (message.type === "response" && message.id === STATE_ID) {
        if (message.success) state.resolve(message.data)
        else state.reject(new Failure("agent_failed", String(message.error)))
      } else if (message.type === "extension_ui_request") {
        if (!DIALOG_METHODS.includes(message.method)) return
        // The agent waits for the answer, and nobody can give it.
        agentProcess.writeJson({ type: "extension_ui_response", id: message.id, cancelled: true })
        turn?.host.emit({
          type: "warning",
          message: `Dismissed the dialog of a pi extension: ${message.title}`,
          raw: message,
        })
      } else {
        turn?.onMessage(message)
      }
    },

    explainExit,
  }
}

function createArgs({ resume, model, effort, permissions, nativeArgs }: AdapterOptions): string[] {
  const args = ["--mode", "rpc"]
  if (resume !== undefined) args.push("--session", resume)
  if (model !== undefined) args.push("--model", model)
  if (effort !== undefined) args.push("--thinking", effort)
  // pi has no approval prompts, but it ignores the extensions and settings of a project that is not trusted.
  if (permissions === "full") args.push("--approve")
  return [...args, ...nativeArgs]
}

/** pi reports a conversation that it cannot open only on stderr. */
export function explainExit(stderr: string): ExitExplanation | undefined {
  const missing = /^(No session found matching|Session found in different project).*/m.exec(stderr)
  return missing ? { code: "session_not_found", message: missing[0] } : undefined
}

class PiTurn implements Turn {
  readonly host: TurnHost
  readonly outcome: Promise<TurnOutcome>
  readonly #settle: PromiseWithResolvers<TurnOutcome>
  readonly #process: AgentProcess
  readonly #sessionId: string
  /** Reports the ID of the session that pi has open. */
  readonly #readSessionId: () => Promise<string>
  readonly #answers: JsonObject[] = []
  #messageNumber = 0
  #isInterrupted = false
  /** The complete answer, while its conversation is being checked. */
  #completed: (TurnOutcome & { status: "completed" }) | undefined

  constructor(
    agentProcess: AgentProcess,
    sessionId: string,
    readSessionId: () => Promise<string>,
    host: TurnHost,
  ) {
    this.host = host
    this.#process = agentProcess
    this.#sessionId = sessionId
    this.#readSessionId = readSessionId
    this.#settle = Promise.withResolvers()
    this.outcome = this.#settle.promise
  }

  start(prompt: string): void {
    this.#start(prompt).catch(this.#settle.reject)
  }

  /** Sends the prompt if pi reports the expected session ID and the turn is still active. */
  async #start(prompt: string): Promise<void> {
    const sessionId = await this.#readSessionId()
    if (sessionId !== this.#sessionId)
      throw new Failure(
        "session_mismatch",
        `pi has switched to another conversation, '${sessionId}'.`,
      )
    if (this.host.isStopping) this.#settle.resolve({ status: "interrupted" })
    else this.#process.writeJson({ id: "prompt", type: "prompt", message: prompt })
  }

  interrupt(): void {
    this.#isInterrupted = true
    this.#process.writeJson({ id: "abort", type: "abort" })
  }

  /** An extension can shut pi down right after the answer, before pi reports the session ID. */
  onExit(): void {
    if (this.#completed) this.#settle.resolve(this.#completed)
  }

  onMessage(message: JsonObject): void {
    switch (message.type) {
      case "response":
        if (message.command !== "prompt") break
        if (!message.success) this.#settle.reject(createFailure(message.error))
        // An extension command has consumed the prompt, so there will be no run.
        else if (message.data?.disposition === "handled") this.#complete(undefined)
        break
      case "message_start":
        this.#messageNumber += 1
        break
      case "message_update":
        this.#onUpdate(message)
        break
      case "message_end":
        if (message.message.role === "assistant") this.#answers.push(message.message)
        break
      case "tool_execution_start":
        this.host.emit({
          type: "tool_start",
          callId: message.toolCallId,
          name: message.toolName,
          input: message.args,
          raw: message,
        })
        break
      case "tool_execution_end":
        this.host.emit({
          type: "tool_end",
          callId: message.toolCallId,
          name: message.toolName,
          output: message.result?.content,
          isError: message.isError === true,
          raw: message,
        })
        break
      case "auto_retry_start":
        this.host.emit({
          type: "warning",
          message: `Request failed, retry ${message.attempt} of ${message.maxAttempts}: ${message.errorMessage}`,
          raw: message,
        })
        break
      case "agent_settled":
        // Unlike `agent_end`, it means that no retry, compaction, or queued message follows.
        this.#finish(message.aborted === true)
    }
  }

  #onUpdate(message: JsonObject): void {
    const { type, delta } = message.assistantMessageEvent
    if (type === "text_delta")
      this.host.emit({
        type: "text",
        messageId: String(this.#messageNumber),
        text: delta,
        raw: message,
      })
    if (type === "thinking_delta") this.host.emit({ type: "reasoning", text: delta, raw: message })
  }

  #finish(isAborted: boolean): void {
    const answer = this.#answers.at(-1)
    if (isAborted || answer?.stopReason === "aborted" || (!answer && this.#isInterrupted)) {
      this.#settle.resolve({ status: "interrupted" })
    } else if (!answer) {
      this.#settle.reject(new Failure("agent_failed", "pi ended the turn without an answer."))
    } else if (answer.stopReason === "error") {
      this.#settle.reject(createFailure(answer.errorMessage))
    } else {
      if (answer.stopReason === "length") {
        this.host.emit({
          type: "warning",
          message: "The model reached its output limit and cut the answer short.",
          raw: answer,
        })
      }
      this.#complete(answer)
    }
  }

  #complete(answer: JsonObject | undefined): void {
    const completed = {
      status: "completed" as const,
      sessionId: this.#sessionId,
      // An extension can end the turn right after a tool call; the text before the call is not an answer.
      text: answer?.stopReason === "toolUse" ? "" : readText(answer?.content),
      usage: answer && {
        inputTokens: this.#answers.reduce(
          (sum, { usage }) => sum + usage.input + usage.cacheRead + usage.cacheWrite,
          0,
        ),
        outputTokens: this.#answers.reduce((sum, { usage }) => sum + usage.output, 0),
      },
      raw: answer,
    }
    this.#completed = completed
    // The turn itself can have switched the conversation, such as by a command of an extension.
    this.#readSessionId()
      .then(sessionId => this.#settle.resolve({ ...completed, sessionId }))
      .catch(this.#settle.reject)
  }
}

function readText(content: readonly JsonObject[] | undefined): string {
  return (content ?? [])
    .filter(({ type }) => type === "text")
    .map(({ text }) => text)
    .join("")
}

/** pi reports provider errors as text that starts with the HTTP status. */
export function createFailure(error: unknown): Failure {
  const message = String(error ?? "pi failed the turn.")
  return new Failure(/^401\b|no api key/i.test(message) ? "auth_required" : "agent_failed", message)
}
