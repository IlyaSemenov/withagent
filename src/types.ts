/** A supported coding agent, named after its command. */
export type AgentName = "claude" | "codex" | "opencode" | "pi"

// contributing/decisions/api/permission-modes.md weighs separate settings against these modes.
/**
 * What the agent may do without asking.
 *
 * - `native`: whatever the user's own configuration of the agent allows; its approval requests go to `onPermissionRequest` and are denied without one.
 * - `read-only`: the agent cannot modify files in `cwd`, enforced by the agent's sandbox; commands and network access stay available.
 * - `full`: the agent does not ask for approval; what its configuration explicitly forbids can stay forbidden.
 *   pi also trusts the settings and extensions of the project.
 */
export type PermissionMode = "native" | "read-only" | "full"

/** An action that the agent asks to approve. */
export interface PermissionRequest {
  agent: AgentName
  /** Name of the tool, which depends on the agent, such as `Bash` for Claude Code and `command` for Codex. */
  tool: string
  /** Description of the action, or the command to run as the agent wrote it, which can have several lines. */
  description: string
  /** The request as the agent sent it. */
  raw: unknown
}

/** Answer to a permission request. */
export type PermissionDecision = "allow" | "deny"

/** Progress of a turn. */
export type AgentEvent = {
  /** The native record behind the event; absent when withagent itself reports it. */ raw?: unknown
} & (
  | { type: "session"; sessionId: string }
  | {
      type: "text"
      /** Tells the messages of a turn apart; the answer is in the result. */ messageId: string
      text: string
    }
  | { type: "reasoning"; text: string }
  | { type: "tool_start"; callId: string; name: string; input: unknown }
  | { type: "tool_end"; callId: string; name: string; output: unknown; isError: boolean }
  | { type: "warning"; message: string }
)

/** Tokens spent on a turn. */
export interface TokenUsage {
  /** Input tokens, including those read from or written to the prompt cache. */
  inputTokens: number
  /** Output tokens, including reasoning. */
  outputTokens: number
}

/** A completed turn; `Output` is the type of the answer for an `outputSchema`. */
export interface TurnResult<Output = unknown> {
  agent: AgentName
  /** Pass it as `resume` to continue the conversation later, even from another process, unless the session is `isolated`. */
  sessionId: string
  /** The final answer, without the messages that the agent wrote between tool calls. */
  text: string
  /** The answer parsed from JSON, when the session has an `outputSchema`, and `undefined` otherwise; `text` is the same answer as JSON. */
  output: Output
  /** Tokens spent on this turn, when the agent reports them. */
  usage?: TokenUsage
  /** The native record that completed the turn, with agent-specific details such as cost; `undefined` when an extension of pi has handled the prompt without the model. */
  raw: unknown
}

// contributing/decisions/api/one-options-object.md weighs other shapes of the API.
/** How to start the agent and open its conversation. `signal` and `startupTimeoutMs` cover only the start. */
export interface SessionOptions {
  agent: AgentName
  /** ID of the conversation to continue. Opening the session fails when that exact conversation cannot be resumed. */
  resume?: string | undefined
  /** Working directory of the agent; the current directory by default. */
  cwd?: string | undefined
  /** Model in the agent's own terms. */
  model?: string | undefined
  /** Reasoning effort in the agent's own terms: effort of Claude Code and Codex, model variant of OpenCode, thinking level of pi. */
  effort?: string | undefined
  /** `native` by default. */
  permissions?: PermissionMode | undefined
  /** Decides on the agent's approval requests in the `native` mode. */
  onPermissionRequest?:
    | ((request: PermissionRequest) => PermissionDecision | Promise<PermissionDecision>)
    | undefined
  // contributing/decisions/api/isolated-sessions.md weighs separate settings against this option.
  /**
   * Uses the agent as a language model: it has no tools, ignores the instructions and the extensions of the user and the project, and does not save the conversation.
   * The login and the model of the user stay.
   * Cannot be combined with `resume`, `permissions`, and `onPermissionRequest`.
   */
  isolated?: boolean | undefined
  /** Instructions for the model in an `isolated` session, which has none by default. */
  systemPrompt?: string | undefined
  // contributing/decisions/api/structured-output.md weighs a schema for each turn and other ways to get a structured answer.
  /**
   * JSON Schema of every answer of the session, with an object at the root; the result then has the parsed answer as `output`.
   * Only the agents that can enforce a schema support it.
   * `output` gets its type from a schema that is written in the call or declared `as const`.
   */
  outputSchema?: object | undefined
  /** Command to run instead of the one named after the agent: a name to find in `PATH`, or a path, relative to the current directory. */
  executable?: string | undefined
  /** Environment variables to add to those of the current process, or to remove with `undefined`. */
  env?: Record<string, string | undefined> | undefined
  /** Extra arguments for the agent's command. They can override what withagent sets, including permissions. */
  nativeArgs?: readonly string[] | undefined
  /** Limit for starting the agent and opening the conversation; one minute by default. */
  startupTimeoutMs?: number | undefined
  /** Cancels opening the session. */
  signal?: AbortSignal | undefined
}

// contributing/decisions/api/progress-through-a-callback.md weighs `onEvent` against an async iterable.
/** Limits and progress of one turn. */
export interface TurnOptions {
  /** Limit for the turn; for `execute`, for the whole call. Unlimited by default. */
  timeoutMs?: number | undefined
  /** Cancels the turn. */
  signal?: AbortSignal | undefined
  /** Receives the progress of the turn in order. An exception thrown here cancels the turn. A returned promise is not awaited, and its rejection cancels the turn while it is running. */
  onEvent?: ((event: AgentEvent) => void) | undefined
}

/** Options of a session with a single turn; `signal` and `timeoutMs` cover both its start and the turn. */
export type ExecuteOptions = SessionOptions & TurnOptions & { prompt: string }

/** `busy` while a turn is running, and `closed` after `close()` or once the agent's process is gone. */
export type SessionState = "idle" | "busy" | "closed"

/** A conversation with a running agent; `Output` is the type of its answers for an `outputSchema`. */
export interface Session<Output = unknown> extends AsyncDisposable {
  readonly agent: AgentName
  /** ID of the conversation in the agent's own storage, where an `isolated` session leaves nothing. */
  readonly id: string
  /** Process ID of the agent. */
  readonly pid: number
  readonly state: SessionState
  /** Runs one turn. Rejects with `session_busy` while another one is running. */
  send(prompt: string, options?: TurnOptions): Promise<TurnResult<Output>>
  /** Stops the agent and the processes it started, as far as they can be found, and cancels a running turn. The conversation can still be resumed, unless the session is `isolated`. */
  close(): Promise<void>
}
