// Uses the test helper of the consumer through its emitted declarations.

import type { createSession, execute } from "withagent"

import {
  getPermissions,
  openTestReviewer,
  runTestCount,
  runTestReview,
  testAgents,
} from "../declarations/test-agents.js"

// The application accepts the test functions in place of the real ones.
export const calls: { createSession: typeof createSession; execute: typeof execute } = testAgents

export async function run() {
  await using session = await openTestReviewer()
  const { text } = await session.send("Continue.")
  const { usage } = await runTestReview()
  const counts: number[] = (await runTestCount()).output
  return [text, usage?.inputTokens, counts, getPermissions() === "read-only"]
}

// @ts-expect-error The agent is unknown.
void testAgents.execute({ agent: "unknown", prompt: "Review." })
