import { realpath, stat } from "node:fs/promises"

import type { Adapter, CreateAdapter } from "./adapter.ts"
import { createClaudeAdapter } from "./adapters/claude.ts"
import { createCodexAdapter } from "./adapters/codex.ts"
import { createOpenCodeAdapter } from "./adapters/opencode.ts"
import { createPiAdapter } from "./adapters/pi.ts"
import { agents } from "./agents.ts"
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
  const adapter = await adapterFactories[agent](options, { ...process.env, ...env })
  const dispose = async () => {
    // Only temporary files would be left, so a failure to remove them must not hide the result.
    await adapter.dispose?.().catch(() => {})
  }
  const command = { ...adapter.command, ...(executable !== undefined && { command: executable }) }
  let agentProcess: AgentProcess
  try {
    agentProcess = await AgentProcess.start(command, {
      cwd: options.cwd,
      env,
      onLine: line => adapter.onLine(line, agentProcess),
    })
  } catch (error) {
    await dispose()
    // The caller knows an executable of its own; otherwise, the message is for the user of the application.
    if (error instanceof Failure && error.code === "agent_not_found" && executable === undefined)
      throw new Failure(
        "agent_not_found",
        `${agents[agent].title} is not installed, or its command '${command.command}' is not in PATH.`,
        { cause: error },
      )
    throw error
  }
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
    async stop(requestExit) {
      await agentProcess.stop(requestExit)
      await dispose()
    },
  }
}

function explainExit(adapter: Adapter, agentProcess: AgentProcess, failure: Failure): Failure {
  const explanation =
    failure.code === "agent_failed" ? adapter.explainExit?.(agentProcess.stderr) : undefined
  return explanation
    ? new Failure(explanation.code, explanation.message, { cause: failure })
    : failure
}
