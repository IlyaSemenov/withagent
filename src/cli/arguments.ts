import { readFileSync } from "node:fs"
import { parseArgs } from "node:util"

import { type AgentName, agents, type PermissionMode } from "../index.ts"

import { MAX_DURATION_MS, parseDuration } from "./duration.ts"

/** What the command prints to stdout: the answer, one JSON object, or events as JSON lines. */
export type OutputFormat = "text" | "json" | "jsonl"

/** A command line that runs an agent. */
export interface RunCommand {
  agent: AgentName
  prompt: string | undefined
  resume: string | undefined
  cwd: string | undefined
  model: string | undefined
  effort: string | undefined
  permissions: PermissionMode | undefined
  isolated: boolean | undefined
  systemPrompt: string | undefined
  outputSchema: object | undefined
  executable: string | undefined
  timeoutMs: number | undefined
  nativeArgs: string[]
}

/** The command line is wrong; the message tells how to fix it. */
export class UsageError extends Error {}

const options = {
  resume: { type: "string" },
  cwd: { type: "string" },
  model: { type: "string" },
  effort: { type: "string" },
  permissions: { type: "string" },
  isolated: { type: "boolean" },
  "system-prompt": { type: "string" },
  "output-schema": { type: "string" },
  executable: { type: "string" },
  timeout: { type: "string" },
  json: { type: "boolean" },
  jsonl: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
} as const

/** Output of `--help`. */
export const helpText = `Usage: withagent <agent> [options] [prompt] [-- <native arguments>]

Runs one prompt with a coding agent installed on this machine and prints the answer.
The native arguments go to the agent as they are and can override the options, including --permissions.

Agents: ${Object.keys(agents).join(", ")}

The prompt comes from the argument or stdin. With both, stdin is read to its end and added after the argument.
Pass a prompt that starts with a dash through stdin.

Options:
  --resume <id>         Continue the conversation with this session ID
  --cwd <directory>     Working directory of the agent
  --model <model>       Model, in the agent's own terms
  --effort <level>      Reasoning effort, in the agent's own terms
  --permissions <mode>  native: your own configuration of the agent, denying what it would ask about (default)
                        read-only: no changes to files in the working directory (claude, codex)
                        full: no approval requests; pi also trusts the settings and extensions of the project
  --isolated            Use the agent as a language model, with your login and model: no tools,
                        instructions, extensions, or saved conversation
  --system-prompt <text>
                        Instructions for the model, with --isolated
  --output-schema <file>
                        JSON Schema of the answer, which is then printed as JSON (claude, codex)
  --executable <path>   Command to run instead of the one named after the agent
  --timeout <duration>  Limit for the whole run, such as 90s, 15m, or 1h
  --json                Print one JSON object with the result or the error
  --jsonl               Print events as JSON lines, and the result or the error as the last one
  -h, --help            Show this help
  -v, --version         Show the version

Exit codes: 0 success, 1 failure, 2 wrong usage, 124 timeout, 130 SIGINT, 143 SIGTERM
`

/** Tells the output format even when the rest of the command line is wrong, so that the error is printed in it. */
export function detectFormat(args: readonly string[]): OutputFormat {
  const own = splitNativeArgs(args).own
  if (own.includes("--jsonl")) return "jsonl"
  return own.includes("--json") ? "json" : "text"
}

/** Parses the command line; throws a `UsageError` when it is wrong. */
export function parseCommand(args: readonly string[]): RunCommand | "help" | "version" {
  const { own, native } = splitNativeArgs(args)
  const { values, positionals } = parseOwnArgs(own)
  if (values.help) return "help"
  if (values.version) return "version"
  if (values.json && values.jsonl) throw new UsageError("Use either --json or --jsonl.")

  const [agent, prompt, ...rest] = positionals
  const names = Object.keys(agents)
  if (agent === undefined) throw new UsageError(`Name an agent: ${names.join(", ")}.`)
  if (!names.includes(agent))
    throw new UsageError(`Unknown agent '${agent}'. Use one of: ${names.join(", ")}.`)
  if (rest.length > 0) throw new UsageError("Quote the prompt to pass it as one argument.")
  return {
    agent: agent as AgentName,
    prompt,
    resume: values.resume,
    cwd: values.cwd,
    model: values.model,
    effort: values.effort,
    permissions: values.permissions as PermissionMode | undefined,
    isolated: values.isolated,
    systemPrompt: values["system-prompt"],
    outputSchema:
      values["output-schema"] === undefined ? undefined : readSchema(values["output-schema"]),
    executable: values.executable,
    timeoutMs: values.timeout === undefined ? undefined : readTimeout(values.timeout),
    nativeArgs: native,
  }
}

function splitNativeArgs(args: readonly string[]): { own: string[]; native: string[] } {
  const separator = args.indexOf("--")
  return separator === -1
    ? { own: [...args], native: [] }
    : { own: args.slice(0, separator), native: args.slice(separator + 1) }
}

function parseOwnArgs(args: string[]) {
  try {
    return parseArgs({ args, options, allowPositionals: true })
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException
    if (code !== "ERR_PARSE_ARGS_UNKNOWN_OPTION") throw new UsageError(message)
    // The runtime advises to pass a positional argument after `--`, where it would go to the agent.
    const [problem] = message.split(". To specify a positional argument")
    throw new UsageError(`${problem}. Pass a prompt that starts with a dash through stdin.`)
  }
}

/** Reads a schema from a file; the API checks that it is an object. */
function readSchema(path: string): object {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as object
  } catch (error) {
    throw new UsageError(`Cannot read the schema from '${path}': ${(error as Error).message}`)
  }
}

function readTimeout(value: string): number {
  const timeoutMs = parseDuration(value)
  if (timeoutMs === undefined)
    throw new UsageError(
      `Wrong duration '${value}'. Use a number with a unit, such as 90s, 15m, or 1h.`,
    )
  if (timeoutMs > MAX_DURATION_MS)
    throw new UsageError(`Duration '${value}' is too long. Use up to ${MAX_DURATION_MS}ms.`)
  return timeoutMs
}
