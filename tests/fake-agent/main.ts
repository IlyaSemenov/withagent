// A fake agent: speaks the protocol of the agent named by the first argument and obeys the directives of prompts.
// Runs on Node.js through the commands that `installFakeAgents` creates.

import { runClaude } from "./claude.ts"
import { runCodex } from "./codex.ts"
import { runOpenCode } from "./opencode.ts"
import { runPi } from "./pi.ts"

const [agent = "", ...args] = process.argv.slice(2)
const run = { claude: runClaude, codex: runCodex, opencode: runOpenCode, pi: runPi }[agent]
if (process.env.FAKE_STARTUP === "hang") {
  process.on("SIGTERM", () => {})
  setInterval(() => {}, 1_000)
} else {
  run?.(args)
}
