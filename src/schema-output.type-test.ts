import type { SchemaOutput } from "./schema-output.ts"
import { createSession, execute } from "./session.ts"
import type { ExecuteOptions } from "./types.ts"

/** Accepts only a value of exactly the type `Expected`. */
declare function expectType<Expected>(): <Actual>(
  value: Actual,
  ..._: (<T>() => T extends Actual ? 1 : 2) extends <T>() => T extends Expected ? 1 : 2
    ? []
    : [error: { DifferentType: Actual }]
) => void

declare function getOutput<const Schema>(schema: Schema): SchemaOutput<Schema>

const base = { agent: "claude", prompt: "Translate." } as const

// The answer of a call
const { output } = await execute({
  ...base,
  outputSchema: {
    type: "object",
    properties: { translations: { type: "array", items: { type: "string" }, minItems: 2 } },
    required: ["translations"],
    additionalProperties: false,
  },
})
expectType<{ translations: string[] }>()(output)

// The answers of a session
await using session = await createSession({
  agent: "codex",
  outputSchema: { type: "object", properties: { count: { type: "integer" } }, required: ["count"] },
})
expectType<{ count: number }>()((await session.send("Count the files.")).output)

// Without a schema, with one that can be missing, and with one whose type does not tell the answer
expectType<unknown>()((await execute(base)).output)
declare const isStrict: boolean
const text = { type: "string" } as const
expectType<unknown>()(
  (await execute({ ...base, outputSchema: isStrict ? text : undefined })).output,
)
expectType<unknown>()((await execute({ ...base, ...(isStrict && { outputSchema: text }) })).output)
declare const options: ExecuteOptions
expectType<unknown>()((await execute(options)).output)
declare const schema: object
expectType<unknown>()((await execute({ ...base, outputSchema: schema })).output)
declare const libraryOutput: { type?: "object"; properties?: Record<string, object> }
expectType<unknown>()(getOutput(libraryOutput))

// Values
expectType<"billing" | "bug">()(getOutput({ type: "string", enum: ["billing", "bug"] }))
expectType<1>()(getOutput({ const: 1 }))
expectType<string | null>()(getOutput({ type: ["string", "null"] }))
expectType<number | boolean>()(getOutput({ anyOf: [{ type: "number" }, { type: "boolean" }] }))
expectType<unknown>()(getOutput({ $ref: "#/$defs/item" }))
expectType<unknown>()(getOutput({} as any))

// Objects and arrays
expectType<{ a: string; b?: { c?: null }[] }>()(
  getOutput({
    type: "object",
    properties: {
      a: { type: "string" },
      b: { type: "array", items: { type: "object", properties: { c: { type: "null" } } } },
    },
    required: ["a"],
  }),
)
expectType<{ a?: string }>()(
  getOutput({ type: "object", properties: { a: { type: "string" } }, required: [] as string[] }),
)
expectType<{ a?: string; b?: string }>()(
  getOutput({
    type: "object",
    properties: { a: text, b: text },
    required: [isStrict ? "a" : "b"],
  }),
)
expectType<{ a?: string }>()(
  getOutput({ type: "object", properties: { a: text }, required: isStrict ? ["a"] : [] }),
)
declare const names: ("a" | "b")[]
expectType<{ a?: string; b?: string }>()(
  getOutput({ type: "object", properties: { a: text, b: text }, required: names }),
)
declare const dictionary: Record<string, { type: "string" }>
expectType<{ [name: string]: unknown }>()(getOutput({ type: "object", properties: dictionary }))
declare const labels: Record<`ui.${string}` | "a", { type: "string" }>
expectType<{ [name: string]: unknown }>()(
  getOutput({ type: "object", properties: labels, required: ["ui.save"] }),
)
declare const columns: Record<number, { type: "string" }>
expectType<{ [name: string]: unknown }>()(getOutput({ type: "object", properties: columns }))
expectType<{ [name: string]: unknown }>()(getOutput({ type: "object" }))
expectType<unknown[]>()(getOutput({ type: "array" }))
expectType<unknown[]>()(
  getOutput({ type: "array", prefixItems: [{ type: "string" }], items: { type: "number" } }),
)
declare const row: { type: "array"; prefixItems?: [{ type: "string" }]; items: { type: "number" } }
expectType<unknown[]>()(getOutput(row))

// @ts-expect-error The misspelled option is still found.
void execute({ ...base, outputShema: {} })
