// The connection between an application in a process of its own and the test that plays its agents.

import type { Socket } from "node:net"

import type { TurnOutcome } from "../adapter.ts"
import { type AgentErrorCode, Failure } from "../error.ts"
import { LineSplitter } from "../process/lines.ts"
import type { AgentEvent, PermissionDecision, SessionOptions } from "../types.ts"

/** Environment variable with the port of the test; while it is set, the package starts no real agents. */
export const TEST_AGENTS_VARIABLE = "WITHAGENT_TEST_AGENTS"

/** Greater than any process ID of macOS and Linux, so that a signal to it reaches no process. */
export const UNUSED_PID = 2 ** 31 - 1

/** What the application sends; each connection serves one session, and `open` comes first. */
export type ApplicationMessage =
  | { type: "open"; options: SessionOptionsRecord }
  | { type: "turn"; prompt: string }
  | { type: "interrupt" }
  | { type: "decision"; id: number; decision: PermissionDecision }
  /** The test closes the connection once it has recorded the end of the session. */
  | { type: "stop" }

/** Options without what JSON cannot hold; `null` in `env` stands for `undefined`, which removes a variable. */
export type SessionOptionsRecord = Omit<
  SessionOptions,
  "env" | "signal" | "onPermissionRequest"
> & { env?: Record<string, string | null> | undefined }

/** What the test sends. */
export type TestMessage =
  | { type: "opened"; sessionId: string }
  | { type: "event"; event: AgentEvent }
  | {
      type: "request"
      id: number
      request: { tool: string; description: string; raw: unknown }
    }
  | { type: "outcome"; outcome: TurnOutcome }
  /** The opening or the turn has failed. */
  | { type: "failed"; failure: FailureRecord }
  /** The agent is gone. */
  | { type: "exited"; failure: FailureRecord }

/** A `Failure` without its cause, and the diagnostic output of the agent. */
export interface FailureRecord {
  code: AgentErrorCode
  message: string
  exitCode?: number | undefined
  signal?: string | undefined
  stderr: string
}

/** Prepares the options for the test, without the functions and signals, which the session applies itself. */
export function createOptionsRecord({
  env,
  signal: _signal,
  onPermissionRequest: _onPermissionRequest,
  ...options
}: SessionOptions): SessionOptionsRecord {
  if (!env) return options
  const entries = Object.entries(env).map(([name, value]) => [name, value ?? null])
  return { ...options, env: Object.fromEntries(entries) }
}

/** Restores the options that the application has passed. */
export function readOptionsRecord({ env, ...options }: SessionOptionsRecord): SessionOptions {
  if (!env) return options
  const entries = Object.entries(env).map(([name, value]) => [name, value ?? undefined])
  return { ...options, env: Object.fromEntries(entries) }
}

/** Prepares a failure for the application; its cause stays in the test, because it can be any value. */
export function createFailureRecord(
  { code, message, exitCode, signal }: Failure,
  stderr: string,
): FailureRecord {
  return { code, message, exitCode, signal, stderr }
}

/** Restores the failure, without a cause. */
export function readFailureRecord({ code, message, exitCode, signal }: FailureRecord): Failure {
  return new Failure(code, message, { exitCode, signal })
}

/** Sends a message as a line of JSON; throws when the message has a value that JSON cannot hold, such as a cycle. */
export function sendMessage(socket: Socket, message: ApplicationMessage | TestMessage): void {
  const line = `${JSON.stringify(message)}\n`
  if (socket.writable) socket.write(line)
}

/** Calls `onMessage` for each message of the other side; an error of the connection only closes it, which the caller must listen for. */
export function receiveMessages<Message extends ApplicationMessage | TestMessage>(
  socket: Socket,
  onMessage: (message: Message) => void,
): void {
  const lines = new LineSplitter(line => onMessage(JSON.parse(line) as Message))
  socket.on("data", (chunk: Buffer) => lines.push(chunk))
  // The end of the connection follows an error and tells enough.
  socket.on("error", () => {})
}
