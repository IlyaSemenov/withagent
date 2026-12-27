import { expect, test } from "bun:test"

import { parseDuration } from "./duration.ts"

test("parses a number with a unit", () => {
  expect(["500ms", "90s", "1.5m", "2h"].map(parseDuration)).toEqual([
    500, 90_000, 90_000, 7_200_000,
  ])
})

test("rejects anything else", () => {
  expect(["90", "0s", "-1s", "1d", "s", ""].map(parseDuration)).toEqual(Array(6).fill(undefined))
})
