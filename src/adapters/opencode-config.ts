import { readdir, readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"

import { Failure, getErrorMessage } from "../error.ts"
import type { JsonObject } from "../json.ts"

type Environment = Record<string, string | undefined>

/** Settings that choose the model and its provider; the others bring instructions, tools, and plugins. */
const MODEL_SETTINGS = [
  "model",
  "small_model",
  "provider",
  "enabled_providers",
  "disabled_providers",
]
const FILE_NAMES = ["opencode.json", "opencode.jsonc"]

/** The settings of the user that an isolated session keeps. */
export interface ModelSettings {
  /** Settings for the top level of the configuration. */
  config: JsonObject
  /** The model and its variant that the agent of an ordinary session has, which win over those of the top level. */
  agent: JsonObject
}

/** Reads the settings of the model from the configuration of the user: its files, the definitions of agents, and the environment. */
export async function readModelSettings(cwd: string, env: Environment): Promise<ModelSettings> {
  const home = env.HOME ?? homedir()
  const globalDirectory = join(env.XDG_CONFIG_HOME || join(home, ".config"), "opencode")
  const otherDirectories = [join(home, ".opencode")]
  if (env.OPENCODE_CONFIG_DIR) otherDirectories.push(resolve(cwd, env.OPENCODE_CONFIG_DIR))
  const readFiles = (directory: string, names: readonly string[]) =>
    names.map(name => readConfig(join(directory, name), env))

  // In the order of OpenCode, where the later ones win.
  const configs = await Promise.all([
    ...readFiles(globalDirectory, ["config.json", ...FILE_NAMES]),
    ...(env.OPENCODE_CONFIG ? [readConfig(resolve(cwd, env.OPENCODE_CONFIG), env)] : []),
    ...readDefinitions(globalDirectory),
    ...otherDirectories.flatMap(directory => [
      ...readFiles(directory, FILE_NAMES),
      ...readDefinitions(directory),
    ]),
  ])
  if (env.OPENCODE_CONFIG_CONTENT)
    configs.push(
      parseConfig(env.OPENCODE_CONFIG_CONTENT, join(cwd, "OPENCODE_CONFIG_CONTENT"), env),
    )
  return pickModelSettings(configs)
}

async function readConfig(path: string, env: Environment): Promise<JsonObject> {
  const text = await readFile(path, "utf8").catch(() => undefined)
  return text === undefined ? {} : parseConfig(text, path, env)
}

/** Reads the models of the agents that are defined in Markdown files of a configuration directory; a mode is the former name of an agent. */
function readDefinitions(directory: string): Promise<JsonObject>[] {
  return [
    readAgents([join(directory, "agent"), join(directory, "agents")], { recursive: true }),
    readAgents([join(directory, "mode"), join(directory, "modes")], { recursive: false }),
  ]
}

async function readAgents(
  directories: readonly string[],
  options: { recursive: boolean },
): Promise<JsonObject> {
  const agent: JsonObject = {}
  for (const directory of directories) {
    const files = await readdir(directory, options).catch(() => [])
    for (const file of files.filter(file => file.endsWith(".md"))) {
      const text = await readFile(join(directory, file), "utf8").catch(() => "")
      const { name = file.slice(0, -".md".length), ...settings } = parseAgent(text)
      agent[name] = settings
    }
  }
  return { agent }
}

/** Reads the name, the model, and its variant from the front matter of an agent, if each is on a line of its own, as in `model: own/a`. */
export function parseAgent(text: string): { name?: string; model?: string; variant?: string } {
  const frontMatter = /^---\r?\n([\s\S]*?)\n---/.exec(text)?.[1] ?? ""
  // The value must match up to the end of the line: a part of a name could be the name of another agent.
  const fields = frontMatter.matchAll(
    /^["']?(name|model|variant)["']?[ \t]*:[ \t]+(?:"([^"\\\n]*)"|'([^'\n]*)'|([^\s"'#>|&*!{[][^\n]*?))(?:[ \t]+#.*)?[ \t]*\r?$/gm,
  )
  return Object.fromEntries(
    Array.from(fields, ([, name, quoted1, quoted2, plain]) => [name, quoted1 ?? quoted2 ?? plain]),
  )
}

/** Merges configurations, the later ones over the earlier ones, and leaves only the settings of the model. */
export function pickModelSettings(configs: readonly JsonObject[]): ModelSettings {
  const merged = mergeSettings(configs)
  const name = merged.default_agent ?? "build"
  // OpenCode still reads `mode`, the former name of `agent`, and lets it win.
  const { model, variant } = { ...merged.agent?.[name], ...merged.mode?.[name] }
  return {
    config: Object.fromEntries(
      Object.entries(merged).filter(([name]) => MODEL_SETTINGS.includes(name)),
    ),
    agent: { ...(model !== undefined && { model }), ...(variant !== undefined && { variant }) },
  }
}

/** Parses a configuration, which `path` names in errors, and makes its references to files absolute, so that it can move to another place. */
export function parseConfig(text: string, path: string, env: Environment): JsonObject {
  let config: JsonObject
  try {
    config = JSON.parse(removeComments(text)) as JsonObject
  } catch (error) {
    throw new Failure(
      "agent_failed",
      `Cannot read the configuration of OpenCode '${path}': ${getErrorMessage(error)}`,
      { cause: error },
    )
  }
  const resolveReference = (_: string, reference: string) => {
    // Like OpenCode, replaces the variables in the path first.
    const file = replaceVariables(reference, env)
    const home = env.HOME ?? homedir()
    return `{file:${resolve(dirname(path), file.trim().replace(/^~(?=\/|$)/, home))}}`
  }
  // The name of the default agent is needed here; OpenCode itself replaces the other variables.
  if (typeof config.default_agent === "string")
    config.default_agent = replaceVariables(config.default_agent, env)
  return JSON.parse(JSON.stringify(config), (_, value: unknown) =>
    typeof value === "string"
      ? value.replace(/\{file:((?:\{env:[^}]+\}|[^}])+)\}/g, resolveReference)
      : value,
  ) as JsonObject
}

function replaceVariables(text: string, env: Environment): string {
  return text.replace(/\{env:([^}]+)\}/g, (_, name: string) => env[name] ?? "")
}

/** Turns JSONC into JSON: removes the comments and the trailing commas, but not inside strings. */
function removeComments(text: string): string {
  return text
    .replace(/^\uFEFF/, "")
    .replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, "$1")
    .replace(/("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g, "$1")
}

/** Merges configurations like OpenCode: objects by their keys, and the later value wins otherwise. */
function mergeSettings(configs: readonly JsonObject[]): JsonObject {
  const result: JsonObject = {}
  for (const config of configs) {
    for (const [name, value] of Object.entries(config)) {
      result[name] =
        isObject(result[name]) && isObject(value) ? mergeSettings([result[name], value]) : value
    }
  }
  return result
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
