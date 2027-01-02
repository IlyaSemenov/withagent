import type { AgentCommand, AgentProcess } from "./process/agent-process.ts"
import type { AgentEvent, PermissionDecision, PermissionMode, TokenUsage } from "./types.ts"

/** Validated options of a session that its adapter applies. */
export interface AdapterOptions {
  /** Canonical path of the working directory. */
  cwd: string
  resume: string | undefined
  model: string | undefined
  effort: string | undefined
  permissions: PermissionMode
  /** Whether the caller decides on approval requests in the `native` mode, so that nothing else may approve them there. */
  hasPermissionHandler: boolean
  /**
   * Whether the agent must work without tools, without the instructions and the extensions of the user and the project, and without saving the conversation, but with the login and the model of the user.
   * The adapter must fail with `unsupported` when the agent does not confirm or may ignore any of this, such as in an older version.
   * The session then never resumes a conversation, and `permissions` are `native`.
   */
  isolated: boolean
  /** Instructions of an isolated session; empty when the model must get none. */
  systemPrompt: string
  /** Schema that the adapter must make the agent enforce. */
  outputSchema: object | undefined
  nativeArgs: readonly string[]
}

// contributing/decisions/agents/agent-protocols.md weighs other ways to run the agents.
/** Creates the adapter of one session for a process with the environment `env`; fails with a `Failure` for options that the agent cannot accept. */
export type CreateAdapter = (
  options: AdapterOptions,
  env: Record<string, string | undefined>,
) => Adapter | Promise<Adapter>

/**
 * Speaks the protocol of one agent.
 * An adapter rejects with a `Failure` what the agent reports.
 * The session handles deadlines and cancellation; the launcher handles the exit of the process while the conversation opens, and the session handles it afterwards.
 * The adapter may leave its promises pending in these cases.
 */
export interface Adapter {
  command: AgentCommand
  /** Opens the conversation; must fail with `session_not_found` unless it is exactly the one to resume. */
  connect(process: AgentProcess): Promise<Connection>
  /** Handles a line of stdout. */
  onLine(line: string, process: AgentProcess): void
  /** Explains an exit during startup by stderr, for agents that report the cause only there. */
  explainExit?(stderr: string): ExitExplanation | undefined
  /** Removes the temporary files that the adapter has created for the process, once it is gone; can be called again. */
  dispose?(): Promise<void>
}

/** Why the agent has exited during startup, for the error of the session. */
export interface ExitExplanation {
  code: "session_not_found" | "auth_required" | "unsupported" | "invalid_options"
  message: string
}

/** An open conversation. */
export interface Connection {
  readonly sessionId: string
  startTurn(prompt: string, host: TurnHost): Turn
  /** Asks the agent to exit when no turn is running. */
  requestExit(): void
}

/** What a turn needs from its session. */
export interface TurnHost {
  /** Whether the turn has been asked to stop; the adapter must check it right before it sends the prompt after a wait. */
  readonly isStopping: boolean
  emit(event: AgentEvent): void
  decide(request: { tool: string; description: string; raw: unknown }): Promise<PermissionDecision>
}

/** A running turn. */
export interface Turn {
  /** Must not settle before the agent is ready for the next turn. */
  outcome: Promise<TurnOutcome>
  /** Asks the agent to stop the turn; `outcome` tells whether it did. */
  interrupt(): void
  /** Called when the agent exits during the turn, unless its protocol is broken. The turn then fails unless this call settles `outcome` with an answer that is already complete. */
  onExit?(): void
}

/** How a turn ended, unless it failed. */
export type TurnOutcome =
  | {
      status: "completed"
      sessionId: string
      /** The answer; with an `outputSchema`, JSON that the agent has accepted as matching it. */
      text: string
      usage: TokenUsage | undefined
      raw: unknown
    }
  | { status: "interrupted" }
