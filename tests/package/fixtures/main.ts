import { AgentError, agents, execute } from "withagent"
import { createTestAgents } from "withagent/testing"

const error = await execute({ agent: "pi", prompt: "Hello", env: { PATH: "/missing" } }).catch(
  (error: unknown) => error,
)

// Both entry points must share the class of the error.
const testAgents = createTestAgents({
  respond() {
    throw new AgentError("auth_required", "Log in first")
  },
})
const testError = await testAgents
  .execute({ agent: "pi", prompt: "Hello" })
  .catch((error: unknown) => error)

console.log(
  JSON.stringify({
    agents: Object.keys(agents),
    code: error instanceof AgentError && error.code,
    testCode: testError instanceof AgentError && testError.code,
  }),
)
