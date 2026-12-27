import { AgentError, agents, execute } from "withagent"

const error = await execute({ agent: "pi", prompt: "Hello", env: { PATH: "/missing" } }).catch(
  (error: unknown) => error,
)

console.log(
  JSON.stringify({ agents: Object.keys(agents), code: error instanceof AgentError && error.code }),
)
