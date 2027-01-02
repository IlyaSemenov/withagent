import type { AgentName } from "./types.ts"

/** Tells why a call failed; stable across agents and their versions. */
export type AgentErrorCode =
  | "invalid_options"
  | "unsupported"
  | "agent_not_found"
  | "auth_required"
  | "session_not_found"
  | "session_mismatch"
  | "session_busy"
  | "session_closed"
  | "timeout"
  | "cancelled"
  | "protocol_error"
  | "agent_failed"
  | "invalid_output"

/** What is known about a failure besides its code and message. */
export interface AgentErrorDetails {
  agent?: AgentName | undefined
  sessionId?: string | undefined
  partialText?: string | undefined
  stderr?: string | undefined
  exitCode?: number | undefined
  signal?: string | undefined
  cause?: unknown
}

/** The only error that the calls of this package reject with. */
export class AgentError extends Error {
  override readonly name = "AgentError"
  readonly code: AgentErrorCode
  readonly agent: AgentName | undefined
  readonly sessionId: string | undefined
  /** What the agent wrote before the turn failed. */
  readonly partialText: string | undefined
  /** The end of what the agent has written to its diagnostic output since its start, so in a session it can be about an earlier turn. */
  readonly stderr: string | undefined
  /** Exit code of the agent, when its process ended by itself. */
  readonly exitCode: number | undefined
  /** Signal that ended the agent's process. */
  readonly signal: string | undefined

  constructor(code: AgentErrorCode, message: string, details: AgentErrorDetails = {}) {
    super(message, "cause" in details ? { cause: details.cause } : undefined)
    this.code = code
    this.agent = details.agent
    this.sessionId = details.sessionId
    this.partialText = details.partialText || undefined
    this.stderr = details.stderr || undefined
    this.exitCode = details.exitCode
    this.signal = details.signal
  }
}

/** A failure inside the package, before the session adds the details that callers see in `AgentError`. */
export class Failure extends Error {
  readonly code: AgentErrorCode
  readonly exitCode: number | undefined
  readonly signal: string | undefined

  constructor(
    code: AgentErrorCode,
    message: string,
    details: { cause?: unknown; exitCode?: number | undefined; signal?: string | undefined } = {},
  ) {
    super(message, "cause" in details ? { cause: details.cause } : undefined)
    this.code = code
    this.exitCode = details.exitCode
    this.signal = details.signal
  }
}

/** Reads the message of anything that can be thrown. */
export function getErrorMessage(error: unknown): string {
  try {
    // The message of an error can be replaced by any value.
    return String(error instanceof Error ? error.message : error)
  } catch {
    // Some values have no text, such as an object without a prototype.
    return "unknown error"
  }
}
