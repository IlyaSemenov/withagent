import { describe, expect, test } from "bun:test"

import { createResultFailure, explainExit } from "./claude.ts"

test("recognizes a version without isolation support", () => {
  expect(explainExit("error: unknown option '--safe-mode'\n")?.code).toBe("unsupported")
  expect(explainExit("error: unknown option '--other'\n")).toBeUndefined()
})

test("recognizes a schema that Claude Code does not accept", () => {
  const reason = 'strict mode: unknown keyword: "prefixItems"'
  expect(explainExit(`Error: --json-schema is not a valid JSON Schema: ${reason}\n`)).toMatchObject(
    { code: "invalid_options", message: expect.stringContaining(reason) },
  )
})

describe("createResultFailure", () => {
  test("recognizes a missing conversation by the reason or, in older versions, by the text", () => {
    const errors = ["No conversation found with session ID: 1"]
    expect(
      createResultFailure({ startup_failure_reason: "resume_target_not_found", errors: ["Lost"] })
        .code,
    ).toBe("session_not_found")
    expect(createResultFailure({ errors })).toMatchObject({
      code: "session_not_found",
      message: errors[0],
    })
  })

  test("recognizes wrong credentials", () => {
    expect(createResultFailure({ result: "Not logged in" }, true).code).toBe("auth_required")
    expect(createResultFailure({ result: "Unauthorized", api_error_status: 401 }).code).toBe(
      "auth_required",
    )
  })

  test("recognizes that the model has not managed to match the schema", () => {
    const errors = ["Failed to provide valid structured output after 5 attempts"]
    expect(
      createResultFailure({ subtype: "error_max_structured_output_retries", errors }),
    ).toMatchObject({ code: "invalid_output", message: errors[0] })
  })

  test("keeps the reason of any other failure", () => {
    expect(createResultFailure({ result: "Overloaded" })).toMatchObject({
      code: "agent_failed",
      message: "Overloaded",
    })
    expect(createResultFailure({ subtype: "error_max_turns" }).message).toBe(
      "Claude Code failed with 'error_max_turns'.",
    )
  })
})
