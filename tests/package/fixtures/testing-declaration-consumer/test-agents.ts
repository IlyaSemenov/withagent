// Uses the test helper of the consumer through its emitted declarations.

import type { createSession, execute } from "withagent"

import {
  getPermissions,
  openTestReviewer,
  runTestCount,
  runTestReview,
  startTestServer,
  testAgents,
} from "../declarations/test-agents.js"

// The application accepts the test functions in place of the real ones.
export const calls: { createSession: typeof createSession; execute: typeof execute } = testAgents

export async function run() {
  await using session = await openTestReviewer()
  const { text } = await session.send("Continue.")
  const { usage } = await runTestReview()
  await using server = await startTestServer()
  const port: string | undefined = Object.values(server.env)[0]
  const counts: number[] = (await runTestCount()).output
  return [
    text,
    usage?.inputTokens,
    counts,
    port,
    server.sessions[0]?.state,
    getPermissions() === "read-only",
  ]
}

// @ts-expect-error The agent is unknown.
void testAgents.execute({ agent: "unknown", prompt: "Review." })
