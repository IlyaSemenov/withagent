import { chmod, mkdir, writeFile } from "node:fs/promises"
import { delimiter, join } from "node:path"

import { agents } from "withagent"

/** Creates commands of all fake agents and returns the environment that runs them instead of the real ones. */
export async function installFakeAgents(directory: string): Promise<Record<string, string>> {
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
  return { PATH: `${bin}${delimiter}${process.env.PATH}`, FAKE_STATE: directory }
}
