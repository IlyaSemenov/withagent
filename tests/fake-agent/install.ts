import { chmod, mkdir, writeFile } from "node:fs/promises"
import { delimiter, join } from "node:path"

import { agents } from "withagent"

const CONFIG_VARIABLES = [
  "OPENCODE_CONFIG",
  "OPENCODE_CONFIG_CONTENT",
  "OPENCODE_CONFIG_DIR",
  "PI_CODING_AGENT_DIR",
]

/** Creates commands of all fake agents and returns the environment that runs them instead of the real ones. */
export async function installFakeAgents(directory: string): Promise<Record<string, string>> {
  // The adapters read some of the configuration of the user themselves, and these would lead them to the real one.
  for (const name of CONFIG_VARIABLES) delete process.env[name]
  const bin = join(directory, "bin")
  await mkdir(bin, { recursive: true })
  for (const agent of Object.keys(agents)) {
    const command = join(bin, agent)
    await writeFile(
      command,
      `#!/bin/sh\nexec node '${join(import.meta.dirname, "main.ts")}' ${agent} "$@"\n`,
    )
    await chmod(command, 0o755)
  }
  return {
    PATH: `${bin}${delimiter}${process.env.PATH}`,
    FAKE_STATE: directory,
    HOME: directory,
    XDG_CONFIG_HOME: join(directory, "config"),
  }
}
