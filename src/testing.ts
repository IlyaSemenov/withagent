// Entry point `withagent/testing`: simulated agents that run on the real session logic.

import { resolve } from "node:path"

import {
  type AgentLauncher,
  type createSession,
  type execute,
  executePrompt,
  openSession,
} from "./session.ts"
import { TestAgent, type TestAgentsOptions, type TestSession } from "./testing/test-agent.ts"
import type { ExecuteOptions, SessionOptions } from "./types.ts"

export type { SchemaOutput } from "./schema-output.ts"
export { serveTestAgents, type TestAgentServer } from "./testing/server.ts"
export type {
  TestAgentsOptions,
  TestAnswer,
  TestPrompt,
  TestSession,
  TestTurn,
} from "./testing/test-agent.ts"
export type * from "./types.ts"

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
