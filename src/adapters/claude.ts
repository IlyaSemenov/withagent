import { randomUUID } from "node:crypto"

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

const UUID = /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i
const INITIALIZE_ID = "initialize"
/** The tool through which the model gives an answer for a schema. */
const OUTPUT_TOOL = "StructuredOutput"

/** What an isolated session turns off. */
const ISOLATION_ARGS = [
  // Leaves out instructions, memory, skills, plugins, hooks, and MCP servers; versions that do not know it refuse to start.
  "--safe-mode",
  // The settings of the user have the model and can have the login; the safe mode ignores the rest of them, except for the language.
  "--setting-sources=user",
  `--settings=${JSON.stringify({ language: "" })}`,
  "--strict-mcp-config",
  "--disable-slash-commands",
  "--tools=",
  "--no-session-persistence",
  // Without a name, Claude Code would ask a model for one, which costs tokens and sends it the prompt once more.
  "--name=withagent",
]

/** Drives `claude -p` over its stream-json protocol, one process per session. */
export const createClaudeAdapter: CreateAdapter = options => {
  const { resume } = options
  // Claude Code also resumes a conversation by its name, which would open another ID.
  if (resume !== undefined && !UUID.test(resume)) {
    throw new Failure("session_not_found", `'${resume}' is not a session ID of Claude Code.`)
  }
  const sessionId = resume ?? randomUUID()
  const started = Promise.withResolvers<void>()
  let turn: ClaudeTurn | undefined

  return {
    command: {
      command: "claude",
      args: createArgs(options, sessionId),
      // Even without tools, Claude Code would replace `@path` in the prompt with the content of the file.
      ...(options.isolated && { env: { CLAUDE_CODE_DISABLE_ATTACHMENTS: "1" } }),
    },

    async connect(agentProcess): Promise<Connection> {
      // Claude Code reports a missing conversation in reply to this request, before it gets a prompt.
      agentProcess.writeJson({
        type: "control_request",
        request_id: INITIALIZE_ID,
        request: { subtype: "initialize" },
      })
      await started.promise
      return {
        sessionId,
        startTurn(prompt, host) {
          turn = new ClaudeTurn(agentProcess, sessionId, host, options.outputSchema !== undefined)
          // Claude Code answers a prompt that starts with one of its commands itself, without the model.
          turn.start(options.isolated && prompt.startsWith("/") ? `\n${prompt}` : prompt)
          return turn
        },
        requestExit: () => agentProcess.endInput(),
      }
    },

    onLine(line, agentProcess) {
      const message = parseJsonObject(line)
      if (!message) return agentProcess.addDiagnostics(`${line}\n`)

      if (message.type === "control_response" && message.response.request_id === INITIALIZE_ID) {
        if (message.response.subtype === "success") started.resolve()
        else started.reject(new Failure("agent_failed", String(message.response.error)))
      } else if (message.type === "control_request") {
        agentProcess.failOnError(answerControlRequest(agentProcess, message, turn))
      } else if (turn) {
        turn.onMessage(message)
      } else if (message.type === "result" && message.is_error) {
        started.reject(createResultFailure(message))
      }
    },

    explainExit,
  }
}

/** Claude Code reports an option that it does not know, and a schema that it does not accept, only on stderr. */
export function explainExit(stderr: string): ExitExplanation | undefined {
  if (/^error: unknown option '--safe-mode'/m.test(stderr))
    return {
      code: "unsupported",
      message: "This version of Claude Code cannot run an isolated session: update it.",
    }
  const reason = /^Error: --json-schema is not a valid JSON Schema: (.*)/m.exec(stderr)?.[1]
  return reason === undefined
    ? undefined
    : {
        code: "invalid_options",
        message: `Claude Code does not accept \`outputSchema\`: ${reason}`,
      }
}

function createArgs(
  {
    resume,
    model,
    effort,
    permissions,
    outputSchema,
    isolated,
    systemPrompt,
    cwd,
    nativeArgs,
  }: AdapterOptions,
  sessionId: string,
): string[] {
  const args = [
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
  ]
  // Sends approval requests to this process.
  args.push("--permission-prompt-tool", "stdio")
  args.push(resume === undefined ? "--session-id" : "--resume", sessionId)
  if (model !== undefined) args.push("--model", model)
  if (effort !== undefined) args.push("--effort", effort)
  if (permissions !== "native") args.push("--dangerously-skip-permissions")
  if (permissions === "read-only") {
    const sandbox = {
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      filesystem: { disabled: false, denyWrite: [cwd] },
    }
    // Only Bash runs in the sandbox, so the other tools that can write, including those of MCP servers, are removed.
    args.push(
      "--tools",
      "Bash,Read,Grep,Glob,WebSearch,WebFetch",
      "--strict-mcp-config",
      "--settings",
      JSON.stringify({ sandbox }),
    )
  }
  if (outputSchema) args.push(`--json-schema=${JSON.stringify(outputSchema)}`)
  if (isolated) args.push(...ISOLATION_ARGS, `--system-prompt=${systemPrompt}`)
  return [...args, ...nativeArgs]
}

async function answerControlRequest(
  agentProcess: AgentProcess,
  message: JsonObject,
  turn: ClaudeTurn | undefined,
): Promise<void> {
  const { request_id, request } = message
  const respond = (response: JsonObject) =>
    agentProcess.writeJson({ type: "control_response", response: { request_id, ...response } })
  if (request.subtype !== "can_use_tool") {
    respond({
      subtype: "error",
      error: `withagent does not support '${request.subtype}' requests.`,
    })
    return
  }
  // An approval would only confirm that the question may be asked; nobody can answer it.
  const isQuestion = request.tool_name === "AskUserQuestion"
  const decision =
    isQuestion || !turn
      ? "deny"
      : await turn.host.decide({
          tool: request.tool_name,
          description: String(
            request.input?.command ??
              request.blocked_path ??
              request.input?.file_path ??
              request.description ??
              request.tool_name,
          ),
          raw: message,
        })
  respond({
    subtype: "success",
    response:
      decision === "allow"
        ? { behavior: "allow", updatedInput: request.input }
        : {
            behavior: "deny",
            message: isQuestion
              ? "No user is available to answer. Decide yourself."
              : "Permission denied.",
          },
  })
}

class ClaudeTurn implements Turn {
  readonly host: TurnHost
  readonly outcome: Promise<TurnOutcome>
  readonly #settle: PromiseWithResolvers<TurnOutcome>
  readonly #process: AgentProcess
  readonly #sessionId: string
  readonly #id = randomUUID()
  readonly #hasOutputSchema: boolean
  readonly #toolNames = new Map<string, string>()
  /** Calls of the tool for structured answers, which are answers rather than actions. */
  readonly #answerCalls = new Set<string>()
  readonly #streamedMessages = new Set<string>()
  #streamingMessage = ""
  #isStarted = false
  #isInterrupted = false
  #hasAuthError = false

  constructor(
    agentProcess: AgentProcess,
    sessionId: string,
    host: TurnHost,
    hasOutputSchema: boolean,
  ) {
    this.host = host
    this.#sessionId = sessionId
    this.#hasOutputSchema = hasOutputSchema
    this.#process = agentProcess
    this.#settle = Promise.withResolvers()
    this.outcome = this.#settle.promise
  }

  start(prompt: string): void {
    this.#process.writeJson({
      type: "user",
      uuid: this.#id,
      session_id: "",
      parent_tool_use_id: null,
      message: { role: "user", content: [{ type: "text", text: prompt }] },
    })
  }

  interrupt(): void {
    this.#isInterrupted = true
    this.#process.writeJson({
      type: "control_request",
      request_id: `interrupt-${this.#id}`,
      request: { subtype: "interrupt" },
    })
  }

  onMessage(message: JsonObject): void {
    if (message.type === "command_lifecycle") {
      if (message.command_uuid !== this.#id) return
      if (message.state === "started") {
        this.#isStarted = true
        // The interruption has stopped the turn that ran before this one.
        if (this.#isInterrupted) this.interrupt()
      }
      if (message.state === "cancelled")
        this.#fail(new Failure("agent_failed", "Claude Code cancelled the turn."))
      return
    }
    // Claude Code runs turns of its own, such as for a finished background task; their messages, including a result with an error, can come while the prompt is queued.
    if (!this.#isStarted) return
    switch (message.type) {
      case "stream_event":
        if (!message.parent_tool_use_id) this.#onStreamEvent(message)
        break
      case "assistant":
        if (message.error === "authentication_failed") this.#hasAuthError = true
        if (!message.parent_tool_use_id) this.#onAssistantMessage(message)
        break
      case "user":
        if (!message.parent_tool_use_id) this.#onToolResults(message)
        break
      case "system":
        if (message.subtype === "api_retry") {
          const cause = [message.error_status, message.error].filter(Boolean).join(" ")
          this.host.emit({
            type: "warning",
            message: `Request failed (${cause}), retry ${message.attempt} of ${message.max_retries}.`,
            raw: message,
          })
        }
        break
      case "result":
        this.#onResult(message)
    }
  }

  #onStreamEvent(message: JsonObject): void {
    const { event } = message
    if (event.type === "message_start") this.#streamingMessage = event.message.id
    if (event.type !== "content_block_delta") return
    this.#streamedMessages.add(this.#streamingMessage)
    if (event.delta.type === "text_delta") {
      this.host.emit({
        type: "text",
        messageId: this.#streamingMessage,
        text: event.delta.text,
        raw: message,
      })
    } else if (event.delta.type === "thinking_delta") {
      this.host.emit({ type: "reasoning", text: event.delta.thinking, raw: message })
    }
  }

  #onAssistantMessage(message: JsonObject): void {
    const { id, content } = message.message
    for (const block of content) {
      if (block.type === "tool_use" && this.#hasOutputSchema && block.name === OUTPUT_TOOL) {
        this.#answerCalls.add(block.id)
        const text = JSON.stringify(block.input)
        this.host.emit({ type: "text", messageId: block.id, text, raw: message })
      } else if (block.type === "tool_use") {
        this.#toolNames.set(block.id, block.name)
        this.host.emit({
          type: "tool_start",
          callId: block.id,
          name: block.name,
          input: block.input,
          raw: message,
        })
      } else if (this.#streamedMessages.has(id)) {
        continue
      } else if (block.type === "text") {
        this.host.emit({ type: "text", messageId: id, text: block.text, raw: message })
      } else if (block.type === "thinking") {
        this.host.emit({ type: "reasoning", text: block.thinking, raw: message })
      }
    }
  }

  #onToolResults(message: JsonObject): void {
    const { content } = message.message
    if (!Array.isArray(content)) return
    for (const block of content) {
      if (block.type !== "tool_result") continue
      if (this.#answerCalls.has(block.tool_use_id)) {
        // The model gets the error and answers again.
        if (block.is_error)
          this.host.emit({
            type: "warning",
            message: `Claude Code rejected an answer: ${readText(block.content)}`,
            raw: message,
          })
        continue
      }
      this.host.emit({
        type: "tool_end",
        callId: block.tool_use_id,
        name: this.#toolNames.get(block.tool_use_id) ?? "",
        output: block.content,
        isError: block.is_error === true,
        raw: message,
      })
    }
  }

  #onResult(message: JsonObject): void {
    if (message.is_error || message.subtype !== "success") {
      this.#fail(createResultFailure(message, this.#hasAuthError))
      return
    }
    // The model can end the turn with plain text, which Claude Code does not check against the schema.
    // In another conversation, the session reports the mismatch instead.
    const hasOutput = message.structured_output !== undefined
    if (this.#hasOutputSchema && !hasOutput && message.session_id === this.#sessionId) {
      this.#fail(
        new Failure(
          "invalid_output",
          "Claude Code ended the turn without an answer for the schema.",
        ),
      )
      return
    }
    const { usage } = message
    this.#settle.resolve({
      status: "completed",
      sessionId: message.session_id,
      text: hasOutput ? JSON.stringify(message.structured_output) : (message.result ?? ""),
      usage: usage && {
        inputTokens:
          usage.input_tokens +
          (usage.cache_creation_input_tokens ?? 0) +
          (usage.cache_read_input_tokens ?? 0),
        outputTokens: usage.output_tokens,
      },
      raw: message,
    })
  }

  #fail(failure: Failure): void {
    if (this.#isInterrupted) this.#settle.resolve({ status: "interrupted" })
    else this.#settle.reject(failure)
  }
}

function readText(content: string | readonly JsonObject[] | undefined): string {
  return typeof content === "string"
    ? content
    : (content ?? []).map(({ text }) => text ?? "").join("")
}

/** Classifies a failed result; `hasAuthError` tells that a message of the turn reported an authentication error. */
export function createResultFailure(result: JsonObject, hasAuthError = false): Failure {
  const message = String(
    result.result || result.errors?.join("\n") || `Claude Code failed with '${result.subtype}'.`,
  )
  // Versions before `startup_failure_reason` report a missing conversation only in the text.
  if (
    result.startup_failure_reason === "resume_target_not_found" ||
    /^No conversation found with session ID/m.test(message)
  ) {
    return new Failure("session_not_found", message)
  }
  if (result.subtype === "error_max_structured_output_retries")
    return new Failure("invalid_output", message)
  if (hasAuthError || result.api_error_status === 401) return new Failure("auth_required", message)
  return new Failure("agent_failed", message)
}
