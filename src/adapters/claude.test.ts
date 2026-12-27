import { describe, expect, test } from "bun:test"

import { createResultFailure } from "./claude.ts"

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
