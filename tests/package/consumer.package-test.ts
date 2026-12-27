// Checks the packed package in consumer projects; the `test:package` script builds it first.

import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { join } from "node:path"

import { type Consumer, createConsumer } from "npm-consumer"

let consumer: Consumer

beforeAll(async () => {
  consumer = await createConsumer({
    fixtures: join(import.meta.dirname, "fixtures"),
  })
}, 60_000)

afterAll(() => consumer?.dispose())

// Compile each entry point separately, so that imports from one cannot hide a missing type export of another.
describe.each([
  { module: "reviewer.ts", declarationConsumer: "declaration-consumer" },
  { module: "test-agents.ts", declarationConsumer: "testing-declaration-consumer" },
])("the declarations of $module", ({ module, declarationConsumer }) => {
  // Check the pinned TypeScript version and the minimum version stated in the install section of the user documentation.
  test.each(["typescript", "typescript-6"])(
    "are emitted, and their use type-checks with %s",
    compiler => consumer.checkDeclarations({ compiler, include: [module], declarationConsumer }),
    60_000,
  )
})

test.each(["node", "bun"])(
  "runs the consumer on %s",
  async runtime => {
    const { stdout } = await consumer.run(runtime, ["main.ts"])
    expect(JSON.parse(stdout) as unknown).toEqual({
      agents: ["claude", "codex", "opencode", "pi"],
      code: "agent_not_found",
      testCode: "auth_required",
    })
  },
  60_000,
)

test("runs the command", async () => {
  const { stdout } = await consumer.run("node", ["command.mjs"])
  expect(stdout.trim()).toBe("true")
}, 60_000)
