import { once } from "node:events"
import { connect, type Socket } from "node:net"
import { resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"

import type { Connection, Turn, TurnHost, TurnOutcome } from "../adapter.ts"
import { Failure, getErrorMessage } from "../error.ts"
import type { AgentLauncher, RunningAgent } from "../session.ts"
import type { SessionOptions } from "../types.ts"

import {
  type ApplicationMessage,
  createOptionsRecord,
  readFailureRecord,
  receiveMessages,
  sendMessage,
  TEST_AGENTS_VARIABLE,
  type TestMessage,
  UNUSED_PID,
} from "./channel.ts"

/** How long to wait for the test to record the end of a session: a test that waits for the application synchronously never does, and its record stays open. */
const STOP_MS = 2_000

/** Creates a launcher whose agents are played by the test that listens on the port. */
export function createRemoteLauncher(port: string): AgentLauncher {
  return {
    resolveDirectory: async path => resolve(path),
    async launch({ sessionOptions }) {
      let socket: Socket
      try {
        // Throws for what is not a port.
        socket = connect({ host: "127.0.0.1", port: Number(port) })
        await once(socket, "connect")
      } catch (error) {
        // A real agent must not take over, since it would spend the limits of the developer.
        throw new Failure(
          "agent_failed",
          `Cannot reach the test agents that ${TEST_AGENTS_VARIABLE} points to: ${getErrorMessage(error)}`,
          { cause: error },
        )
      }
      return new RemoteAgent(socket, sessionOptions)
    },
  }
}

/** An agent of one session that a test plays in another process. */
class RemoteAgent implements RunningAgent {
  readonly pid = UNUSED_PID
  readonly exited: Promise<Failure>
  stderr = ""
  readonly #socket: Socket
  readonly #options: SessionOptions
  readonly #opened = Promise.withResolvers<string>()
  readonly #closed: Promise<unknown>
  #host: TurnHost | undefined
  #outcome: PromiseWithResolvers<TurnOutcome> | undefined
  #stopping: Promise<void> | undefined

  constructor(socket: Socket, options: SessionOptions) {
    this.#socket = socket
    this.#options = options
    const exited = Promise.withResolvers<Failure>()
    this.exited = exited.promise
    this.#closed = new Promise(resolve => socket.once("close", resolve))
    // The opening may fail after the session has stopped waiting for it.
    this.#opened.promise.catch(() => {})
    void this.exited.then(failure => this.#opened.reject(failure))
    void this.#closed.then(() =>
      exited.resolve(new Failure("agent_failed", "The test has closed the agent.")),
    )
    receiveMessages<TestMessage>(socket, message => {
      if (message.type === "failed" || message.type === "exited")
        this.stderr = message.failure.stderr
      switch (message.type) {
        case "opened":
          return this.#opened.resolve(message.sessionId)
        case "event":
          return this.#host?.emit(message.event)
        case "request":
          return void this.#decide(message.id, message.request)
        case "outcome":
          return this.#outcome?.resolve(message.outcome)
        case "failed": {
          const failure = readFailureRecord(message.failure)
          this.#opened.reject(failure)
          return this.#outcome?.reject(failure)
        }
        case "exited":
          return exited.resolve(readFailureRecord(message.failure))
      }
    })
  }

  async connect(): Promise<Connection> {
    this.#send({ type: "open", options: createOptionsRecord(this.#options) })
    return {
      sessionId: await this.#opened.promise,
      startTurn: (prompt, host) => this.#startTurn(prompt, host),
      requestExit() {},
    }
  }

  stop(): Promise<void> {
    this.#stopping ??= this.#stop()
    return this.#stopping
  }

  async #stop(): Promise<void> {
    this.#send({ type: "stop" })
    const controller = new AbortController()
    await Promise.race([
      this.#closed,
      delay(STOP_MS, undefined, { signal: controller.signal }).catch(() => {}),
    ])
    controller.abort()
    this.#socket.destroy()
  }

  #startTurn(prompt: string, host: TurnHost): Turn {
    this.#host = host
    this.#outcome = Promise.withResolvers()
    this.#send({ type: "turn", prompt })
    return {
      outcome: this.#outcome.promise,
      interrupt: () => this.#send({ type: "interrupt" }),
    }
  }

  async #decide(id: number, request: Parameters<TurnHost["decide"]>[0]): Promise<void> {
    const decision = (await this.#host?.decide(request)) ?? "deny"
    this.#send({ type: "decision", id, decision })
  }

  #send(message: ApplicationMessage): void {
    sendMessage(this.#socket, message)
  }
}
