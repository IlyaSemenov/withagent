// Entry point `withagent/testing`: simulated agents that run on the real session logic.

import { randomUUID } from "node:crypto"
import { resolve } from "node:path"
import { setImmediate } from "node:timers/promises"

import type { Connection, Turn, TurnHost, TurnOutcome } from "./adapter.ts"
import { AgentError, type AgentErrorCode, Failure, getErrorMessage } from "./error.ts"
import {
  type AgentLauncher,
  type createSession,
  type execute,
  executePrompt,
  openSession,
  type RunningAgent,
} from "./session.ts"
import type {
  AgentEvent,
  AgentName,
  ExecuteOptions,
  PermissionDecision,
  Session,
  SessionOptions,
  SessionState,
  TokenUsage,
} from "./types.ts"

export type { SchemaOutput } from "./schema-output.ts"
export type * from "./types.ts"

/** Greater than any process ID of macOS and Linux, so that a signal to it reaches no process. */
const UNUSED_PID = 2 ** 31 - 1

/** Failures after which the agent of a real session is gone. */
const CLOSING_CODES: readonly AgentErrorCode[] = [
  "session_closed",
  "session_mismatch",
  "protocol_error",
]

/** A prompt for a test agent to answer. */
export interface TestPrompt {
  readonly agent: AgentName
  readonly sessionId: string
  /** The options that the application opened the session with. */
  readonly options: SessionOptions
  readonly prompt: string
  /** Number of the prompt within its session, from 1. */
  readonly turn: number
}

/** What a test agent can do before it answers. */
export interface TestTurn {
  /** Aborted when the turn is stopped, such as by a timeout. The turn then ends without waiting for `respond`. */
  readonly signal: AbortSignal
  /** Reports progress to `onEvent` of the application. */
  readonly emit: (event: Exclude<AgentEvent, { type: "session" }>) => void
  /** Asks for approval as a real agent does: `permissions` and `onPermissionRequest` of the application decide. */
  readonly requestPermission: (request: {
    tool: string
    description: string
    raw?: unknown
  }) => Promise<PermissionDecision>
}

/** The answer of a test agent: its text, or the text with other fields of the result. */
export type TestAnswer = string | { text: string; usage?: TokenUsage; raw?: unknown }

/** How test agents behave. */
export interface TestAgentsOptions {
  /**
   * Answers a prompt, or throws an `AgentError` to fail the turn; any other error becomes the cause of `protocol_error`.
   * Without it, the answers are empty.
   */
  respond?: ((prompt: TestPrompt, turn: TestTurn) => TestAnswer | Promise<TestAnswer>) | undefined
  /** Called when a session opens; throws an `AgentError` to keep it from opening. */
  onOpen?: ((options: SessionOptions) => void | Promise<void>) | undefined
}

/** A session that the application has opened, or tried to open with valid options. */
export interface TestSession {
  readonly agent: AgentName
  readonly id: string
  /** A copy of the options that the application passed. */
  readonly options: SessionOptions
  /** The prompts that the agent has received. */
  readonly prompts: readonly string[]
  readonly state: SessionState
}

/** Functions that replace `createSession` and `execute`, and a record of their sessions. */
export interface TestAgents {
  readonly createSession: typeof createSession
  readonly execute: typeof execute
  /** Sessions in the order of their opening, including those of `execute`. */
  readonly sessions: readonly TestSession[]
  /** Forgets the recorded sessions. */
  readonly reset: () => void
}

/**
 * Creates simulated agents to test an application without starting real ones.
 * The session works as with real agents, but options such as `resume`, `model`, and `cwd` are not checked against a real agent or the system.
 */
export function createTestAgents(behavior: TestAgentsOptions = {}): TestAgents {
  const sessions: TestAgent[] = []
  const launcher: AgentLauncher = {
    resolveDirectory: async path => resolve(path),
    async launch({ sessionOptions }) {
      const testAgent = new TestAgent(sessionOptions, behavior)
      sessions.push(testAgent)
      return testAgent
    },
  }
  return {
    // The type of the answer follows from the schema, as for the real functions.
    createSession: ((options: SessionOptions) =>
      openSession(launcher, options)) as typeof createSession,
    execute: ((options: ExecuteOptions) => executePrompt(launcher, options)) as typeof execute,
    sessions,
    reset() {
      sessions.length = 0
    },
  }
}

/** Simulates the agent of one session and records its prompts. */
class TestAgent implements RunningAgent, TestSession {
  readonly pid = UNUSED_PID
  readonly agent: AgentName
  readonly id: string
  readonly options: SessionOptions
  readonly prompts: string[] = []
  readonly exited: Promise<Failure>
  stderr = ""
  readonly #behavior: TestAgentsOptions
  readonly #resolveExited: (failure: Failure) => void
  #hasExited = false
  #session: Session | undefined
  /** Stops the running turn; what `respond` does after the end of its turn must have no effect. */
  #turn: AbortController | undefined

  constructor(options: SessionOptions, behavior: TestAgentsOptions) {
    this.agent = options.agent
    this.id = options.resume ?? randomUUID()
    this.options = options
    this.#behavior = behavior
    const { promise, resolve } = Promise.withResolvers<Failure>()
    this.exited = promise
    this.#resolveExited = resolve
  }

  get state(): SessionState {
    return this.#session?.state ?? (this.#hasExited ? "closed" : "idle")
  }

  async connect(): Promise<Connection> {
    try {
      await this.#behavior.onOpen?.(this.options)
    } catch (error) {
      throw this.#fail(error)
    }
    return {
      sessionId: this.id,
      startTurn: (prompt, host) => this.#startTurn(prompt, host),
      requestExit() {},
    }
  }

  onSession(session: Session): void {
    this.#session = session
  }

  async stop(): Promise<void> {
    this.#exit(new Failure("agent_failed", "The agent was stopped."))
  }

  #exit(failure: Failure): void {
    if (this.#hasExited) return
    this.#hasExited = true
    const turn = this.#turn
    this.#turn = undefined
    turn?.abort()
    this.#resolveExited(failure)
  }

  #startTurn(prompt: string, host: TurnHost): Turn {
    const turn = new AbortController()
    this.#turn = turn
    this.prompts.push(prompt)
    const interrupted = Promise.withResolvers<TurnOutcome>()
    const outcome = Promise.race([this.#answer(prompt, host, turn), interrupted.promise]).finally(
      () => {
        if (this.#turn === turn) this.#turn = undefined
      },
    )
    return {
      outcome,
      interrupt() {
        turn.abort()
        // Let an answer from an `abort` listener win, as when a real agent finishes while it is being stopped.
        void setImmediate().then(() => interrupted.resolve({ status: "interrupted" }))
      },
    }
  }

  async #answer(prompt: string, host: TurnHost, turn: AbortController): Promise<TurnOutcome> {
    const { respond = () => "" } = this.#behavior
    const { agent, id: sessionId, options } = this
    const isRunning = () => this.#turn === turn
    let hasText = false
    const emit: TestTurn["emit"] = event => {
      if (!isRunning()) return
      hasText ||= event.type === "text"
      host.emit(event)
    }
    /** Emits the text of the answer or the error, unless `respond` has emitted text itself. */
    const emitText = (text: string | undefined) => {
      if (text && !hasText) emit({ type: "text", messageId: "answer", text })
    }
    try {
      const answer = await respond(
        { agent, sessionId, options, prompt, turn: this.prompts.length },
        {
          signal: turn.signal,
          emit,
          requestPermission: async ({ tool, description, raw }) =>
            isRunning() ? host.decide({ tool, description, raw }) : "deny",
        },
      )
      const { text, usage, raw } =
        typeof answer === "string" ? { text: answer, usage: undefined, raw: undefined } : answer
      emitText(text)
      return { status: "completed", sessionId, text, usage, raw }
    } catch (error) {
      if (!isRunning()) throw error
      if (error instanceof AgentError) emitText(error.partialText)
      throw this.#fail(error)
    }
  }

  /** Converts an error of the test to a failure of the agent; stops the agent when a real one would be gone. */
  #fail(error: unknown): Failure {
    if (!(error instanceof AgentError)) {
      const failure = new Failure("protocol_error", getErrorMessage(error), { cause: error })
      this.#exit(failure)
      return failure
    }
    const { code, message, cause, stderr, exitCode, signal } = error
    if (stderr !== undefined) this.stderr = stderr
    const failure = new Failure(code, message, { cause, exitCode, signal })
    if (CLOSING_CODES.includes(code) || exitCode !== undefined || signal !== undefined)
      this.#exit(failure)
    return failure
  }
}
