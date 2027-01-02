import { expect, test } from "bun:test"

import { createFailure, explainExit } from "./pi.ts"

test("recognizes a conversation that pi cannot open", () => {
  expect(explainExit("No session found matching 'x'")).toEqual({
    code: "session_not_found",
    message: "No session found matching 'x'",
  })
  expect(
    explainExit(
      "Session found in different project: /p\nFork this session into current directory? [y/N]",
    ),
  ).toEqual({
    code: "session_not_found",
    message: "Session found in different project: /p",
  })
  expect(explainExit("Error: Unknown option: --x")).toBeUndefined()
})

test("recognizes a version without isolation support", () => {
  expect(explainExit("Error: Unknown option: --no-mcp\n")).toEqual({
    code: "unsupported",
    message: "This version of pi cannot run an isolated session: it has no '--no-mcp'.",
  })
})

test("recognizes a version that lacks several options of the isolation", () => {
  expect(explainExit("Error: Unknown options: --own, --no-mcp\n")?.code).toBe("unsupported")
})

test("recognizes wrong credentials", () => {
  expect(
    ["401: {}", '401 {"type":"error"}', "No API key found for deepseek."].map(
      text => createFailure(text).code,
    ),
  ).toEqual(Array(3).fill("auth_required"))
  expect(createFailure("503 overloaded").code).toBe("agent_failed")
})
