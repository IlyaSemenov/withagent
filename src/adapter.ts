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
  nativeArgs: readonly string[]
}

// contributing/decisions/agents/agent-protocols.md weighs other ways to run the agents.
/** Creates the adapter of one session; throws a `Failure` for options that the agent cannot accept. */
export type CreateAdapter = (options: AdapterOptions) => Adapter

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
}

/** Why the agent has exited during startup, for the error of the session. */
export interface ExitExplanation {
  code: "session_not_found" | "auth_required"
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
      text: string
      usage: TokenUsage | undefined
      raw: unknown
    }
  | { status: "interrupted" }
