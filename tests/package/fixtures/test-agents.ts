// A test helper of a consumer; it imports only the testing entry point, so its declarations fail if that does not export a type.

import { createTestAgents, serveTestAgents } from "withagent/testing"

export const testAgents = createTestAgents({ respond: ({ prompt }) => `Answer to ${prompt}` })

export function startTestServer() {
  return serveTestAgents({ respond: ({ prompt }) => `Answer to ${prompt}` })
}

export function openTestReviewer() {
  return testAgents.createSession({ agent: "codex", permissions: "read-only" })
}

export function runTestReview() {
  return testAgents.execute({ agent: "codex", prompt: "Review the working tree." })
}

export function runTestCount() {
  const outputSchema = { type: "array", items: { type: "number" } } as const
  return testAgents.execute({ agent: "codex", prompt: "Count the files.", outputSchema })
}

export function getPermissions() {
  return testAgents.sessions[0]?.options.permissions
}
