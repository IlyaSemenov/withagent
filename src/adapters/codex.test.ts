import { describe, expect, test } from "bun:test"

import { createTurnFailure, pickFinalAnswer } from "./codex.ts"

describe("pickFinalAnswer", () => {
  test("prefers the final answer to later messages", () => {
    const messages = [
      { phase: "final_answer", text: "answer" },
      { phase: "commentary", text: "comment" },
    ]
    expect(pickFinalAnswer(messages)).toBe("answer")
  })

  test("takes the last message of a model that does not tell the phase", () => {
    expect(
      pickFinalAnswer([null, null].map((phase, index) => ({ phase, text: `message ${index}` }))),
    ).toBe("message 1")
  })

  test("does not take commentary for an answer", () => {
    expect(pickFinalAnswer([{ phase: "commentary", text: "comment" }])).toBe("")
  })
})

describe("createTurnFailure", () => {
  test("recognizes wrong credentials", () => {
    expect(createTurnFailure({ message: "No", codexErrorInfo: "unauthorized" }).code).toBe(
      "auth_required",
    )
    expect(
      createTurnFailure({
        message: "No",
        codexErrorInfo: { responseStreamConnectionFailed: { httpStatusCode: 401 } },
      }).code,
    ).toBe("auth_required")
  })

  test("keeps the details of any other failure", () => {
    const error = {
      message: "Limit reached",
      additionalDetails: "Try later",
      codexErrorInfo: "usageLimitExceeded",
    }
    expect(createTurnFailure(error)).toMatchObject({
      code: "agent_failed",
      message: "Limit reached\nTry later",
    })
  })
})
