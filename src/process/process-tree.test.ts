import { expect, test } from "bun:test"

import { findProcessTree, findSurvivors, parseProcessList } from "./process-tree.ts"

const processes = parseProcessList(`
    1     0     1
  100     1   100
  101   100   100
  102   101   102
  103   102   102
  104     1   100
  200     1   200
  201   200   200
`)

test("finds descendants in other groups and orphans in the group", () => {
  expect(findProcessTree(processes, 100).map(({ pid }) => pid)).toEqual([101, 102, 103, 104])
})

test("does not take a process ID reused in another group for a survivor", () => {
  const tree = findProcessTree(processes, 100)
  const later = parseProcessList("102 1 102\n103 1 900\n")
  expect(findSurvivors(later, tree).map(({ pid }) => pid)).toEqual([102])
})
