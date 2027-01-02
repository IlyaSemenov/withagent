import { once } from "node:events"
import { type AddressInfo, createServer, type Socket } from "node:net"

import type { Connection, Turn, TurnHost } from "../adapter.ts"
import { Failure, getErrorMessage } from "../error.ts"
import type { PermissionDecision } from "../types.ts"

import {
  type ApplicationMessage,
  createFailureRecord,
  readOptionsRecord,
  receiveMessages,
  sendMessage,
  TEST_AGENTS_VARIABLE,
  type TestMessage,
} from "./channel.ts"
import { TestAgent, type TestAgentsOptions, type TestSession } from "./test-agent.ts"

/** Simulated agents for applications in processes of their own, and a record of their sessions. */
export interface TestAgentServer extends AsyncDisposable {
  /** Variables to add to the environment of the application. */
  readonly env: Readonly<Record<string, string>>
  /** Sessions in the order of their opening. */
  readonly sessions: readonly TestSession[]
  /** Forgets the recorded sessions. */
  readonly reset: () => void
  /** Stops the agents and closes their sessions; an application that still uses them gets an error. */
  readonly close: () => Promise<void>
}

/**
 * Starts simulated agents for an application that runs in a process of its own, such as a command or a development server.
 * withagent in a process with the variables of `env` uses them instead of the real agents.
 */
export async function serveTestAgents(behavior: TestAgentsOptions = {}): Promise<TestAgentServer> {
  const sessions: TestAgent[] = []
  const sockets = new Map<Socket, () => void>()
  const server = createServer(socket => {
    const end = serveSession(socket, behavior, sessions)
    sockets.set(socket, end)
    socket.once("close", () => {
      end()
      sockets.delete(socket)
    })
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const closed = once(server, "close")
  const close = async () => {
    server.close()
    for (const [socket, end] of sockets) {
      // The server closes before its sockets report their end, and the record must be complete by then.
      end()
      socket.destroy()
    }
    await closed
  }
  return {
    env: { [TEST_AGENTS_VARIABLE]: String((server.address() as AddressInfo).port) },
    sessions,
    reset() {
      sessions.length = 0
    },
    close,
    [Symbol.asyncDispose]: close,
  }
}

/** Plays the agent of one connection; returns a function that ends its session. */
function serveSession(
  socket: Socket,
  behavior: TestAgentsOptions,
  sessions: TestAgent[],
): () => void {
  let testAgent: TestAgent | undefined
  let connection: Connection | undefined
  let turn: Turn | undefined
  /** Approval requests without a decision yet. */
  const requests = new Map<number, (decision: PermissionDecision) => void>()
  let requestCount = 0
  const send = (message: TestMessage) => sendMessage(socket, message)
  const sendFailure = (type: "failed" | "exited", error: unknown) => {
    const failure =
      error instanceof Failure ? error : new Failure("protocol_error", getErrorMessage(error))
    send({ type, failure: createFailureRecord(failure, testAgent?.stderr ?? "") })
  }
  const host: TurnHost = {
    isStopping: false,
    emit: event => send({ type: "event", event }),
    decide: request =>
      new Promise(resolve => {
        const id = requestCount++
        send({ type: "request", id, request })
        requests.set(id, resolve)
      }),
  }
  receiveMessages<ApplicationMessage>(socket, message => {
    switch (message.type) {
      case "open":
        testAgent = new TestAgent(readOptionsRecord(message.options), behavior)
        sessions.push(testAgent)
        void testAgent.exited.then(failure => sendFailure("exited", failure))
        testAgent
          .connect()
          .then(opened => {
            connection = opened
            send({ type: "opened", sessionId: opened.sessionId })
          })
          .catch((error: unknown) => sendFailure("failed", error))
        break
      case "turn":
        turn = connection?.startTurn(message.prompt, host)
        turn?.outcome
          .then(outcome => {
            try {
              send({ type: "outcome", outcome })
            } catch (error) {
              // The answer does not fit in JSON, which counts as an error of `respond`.
              throw testAgent?.fail(error)
            }
          })
          .catch((error: unknown) => sendFailure("failed", error))
        break
      case "interrupt":
        turn?.interrupt()
        break
      case "decision":
        requests.get(message.id)?.(message.decision)
        requests.delete(message.id)
        break
      case "stop":
        // The application waits for the end of the connection, so the test finds the session closed once the application has exited.
        end()
        socket.end()
    }
  })
  return end

  function end(): void {
    void testAgent?.stop()
    for (const resolve of requests.values()) resolve("deny")
    requests.clear()
  }
}
