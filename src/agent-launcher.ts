import { realpath, stat } from "node:fs/promises"

import type { Adapter, CreateAdapter } from "./adapter.ts"
import { createClaudeAdapter } from "./adapters/claude.ts"
import { createCodexAdapter } from "./adapters/codex.ts"
import { createOpenCodeAdapter } from "./adapters/opencode.ts"
import { createPiAdapter } from "./adapters/pi.ts"
import { Failure, getErrorMessage } from "./error.ts"
import { AgentProcess } from "./process/agent-process.ts"
import type { AgentLauncher, LaunchRequest, RunningAgent } from "./session.ts"
import type { AgentName } from "./types.ts"

const adapterFactories: Record<AgentName, CreateAdapter> = {
  claude: createClaudeAdapter,
  codex: createCodexAdapter,
  opencode: createOpenCodeAdapter,
  pi: createPiAdapter,
}

/** Runs the installed agents as child processes. */
export const agentLauncher: AgentLauncher = { resolveDirectory, launch }

async function resolveDirectory(path: string): Promise<string> {
  try {
    const directory = await realpath(path)
    if ((await stat(directory)).isDirectory()) return directory
  } catch (error) {
    throw new Failure(
      "invalid_options",
      `Cannot use the working directory '${path}': ${getErrorMessage(error)}`,
      { cause: error },
    )
  }
  throw new Failure("invalid_options", `The working directory '${path}' is not a directory.`)
}

async function launch({ agent, options, executable, env }: LaunchRequest): Promise<RunningAgent> {
  const adapter = adapterFactories[agent](options)
  const command = { ...adapter.command, ...(executable !== undefined && { command: executable }) }
  const agentProcess: AgentProcess = await AgentProcess.start(command, {
    cwd: options.cwd,
    env,
    onLine: line => adapter.onLine(line, agentProcess),
  })
  return {
    pid: agentProcess.pid,
    get stderr() {
      return agentProcess.stderr
    },
    exited: agentProcess.exited,
    connect() {
      const exited = agentProcess.exited.then(failure => {
        throw explainExit(adapter, agentProcess, failure)
      })
      return Promise.race([adapter.connect(agentProcess), exited])
    },
    stop: requestExit => agentProcess.stop(requestExit),
  }
}

function explainExit(adapter: Adapter, agentProcess: AgentProcess, failure: Failure): Failure {
  const explanation =
    failure.code === "agent_failed" ? adapter.explainExit?.(agentProcess.stderr) : undefined
  return explanation
    ? new Failure(explanation.code, explanation.message, { cause: failure })
    : failure
}
