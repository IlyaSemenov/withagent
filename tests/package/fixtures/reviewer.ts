// A consumer module of the package: the declarations of its values must name the types of the package.

import { agents, createSession, execute } from "withagent"

export const capabilities = agents.codex

export function openReviewer(cwd: string) {
  return createSession({ agent: "codex", cwd, permissions: "read-only" })
}

export async function review(cwd: string) {
  const { text, usage } = await execute({ agent: "codex", cwd, prompt: "Review the working tree." })
  return { text, usage }
}

export function openClassifier() {
  return createSession({
    agent: "codex",
    isolated: true,
    outputSchema: {
      type: "object",
      properties: { topic: { type: "string", enum: ["billing", "bug"] } },
      required: ["topic"],
    },
  })
}
