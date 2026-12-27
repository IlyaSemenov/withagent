import { expect, test } from "bun:test"

import { LineSplitter } from "./lines.ts"

function split(chunks: Buffer[]): string[] {
  const lines: string[] = []
  const splitter = new LineSplitter(line => lines.push(line))
  for (const chunk of chunks) splitter.push(chunk)
  splitter.flush()
  return lines
}

test("gives the same lines however the stream is cut", () => {
  const input = Buffer.from('{"a":"\u{1f680} é"}\r\n\n{"b":"x\u2028y\u2029z"}\nlast')
  const lines = ['{"a":"\u{1f680} é"}', '{"b":"x\u2028y\u2029z"}', "last"]
  expect(split([input])).toEqual(lines)
  expect(split([...input].map(byte => Buffer.from([byte])))).toEqual(lines)
})
