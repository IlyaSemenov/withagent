/** A record of an agent, whose shape is known only from its protocol. */
export type JsonObject = Record<string, any>

/** Parses a protocol line, or returns `undefined` for text that the agent or a wrapper script printed around its protocol. */
export function parseJsonObject(line: string): JsonObject | undefined {
  if (!line.startsWith("{")) return undefined
  try {
    return JSON.parse(line) as JsonObject
  } catch {
    return undefined
  }
}
