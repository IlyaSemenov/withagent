import { type ChildProcessByStdio, spawn } from "node:child_process"
import { once } from "node:events"
import type { Socket } from "node:net"
import type { Readable, Writable } from "node:stream"
import { setTimeout as delay } from "node:timers/promises"

import { Failure, getErrorMessage } from "../error.ts"

import { LineSplitter } from "./lines.ts"
import {
  findProcessTree,
  findSurvivors,
  hasProcesses,
  listProcesses,
  type ProcessEntry,
  sendSignal,
} from "./process-tree.ts"

const STDERR_TAIL_CHARS = 8_000
/** How long to wait for the rest of the output after the exit: a surviving child of the agent can hold the pipes open forever. */
const OUTPUT_DRAIN_MS = 250
/** How long an agent may keep running after the end of its output, such as to clean up before it exits. */
const EXIT_AFTER_OUTPUT_MS = 2_000
const REQUESTED_EXIT_MS = 3_000
const SIGTERM_EXIT_MS = 2_000
const SIGKILL_EXIT_MS = 1_000
const SURVIVORS_EXIT_MS = 500

/** The command that starts an agent. */
export interface AgentCommand {
  command: string
  args: readonly string[]
  env?: Record<string, string>
}

/**
 * A running agent with everything it starts.
 * The agent leads a process group of its own, and a watchdog kills the group when the current process dies without closing the agent.
 */
export class AgentProcess {
  readonly pid: number
  /** Resolves once the agent's process is gone and its output is read, which is limited in time, since another process can hold the output open; the reason is the failure of a turn that was running. */
  readonly exited: Promise<Failure>
  readonly #child: ChildProcessByStdio<Writable, Readable, Readable>
  #disarmWatchdog = () => {}
  #stderr = ""
  #failure: Failure | undefined
  #hasExited = false
  #stopping: Promise<void> | undefined

  /** Starts the agent; the caller owns the process and must `stop` it. */
  static async start(
    { command, args, env }: AgentCommand,
    options: {
      cwd: string
      env: Record<string, string | undefined>
      onLine: (line: string) => void
    },
  ): Promise<AgentProcess> {
    let child: ChildProcessByStdio<Writable, Readable, Readable>
    try {
      // `spawn` throws some errors and emits the others.
      child = spawn(command, args, {
        cwd: options.cwd,
        env: { ...process.env, ...options.env, ...env },
        stdio: ["pipe", "pipe", "pipe"],
        detached: true,
      })
      await once(child, "spawn")
    } catch (error) {
      throw createStartFailure(command, error)
    }
    const agentProcess = new AgentProcess(child, command, options.onLine)
    try {
      agentProcess.#disarmWatchdog = await startWatchdog(agentProcess.pid)
    } catch (error) {
      await agentProcess.stop()
      throw new Failure(
        "agent_failed",
        `Cannot start the watchdog of '${command}': ${getErrorMessage(error)}`,
        { cause: error },
      )
    }
    return agentProcess
  }

  private constructor(
    child: ChildProcessByStdio<Writable, Readable, Readable>,
    command: string,
    onLine: (line: string) => void,
  ) {
    this.#child = child
    this.pid = child.pid as number

    const lines = new LineSplitter(line => {
      if (this.#failure) return
      try {
        onLine(line)
      } catch (error) {
        this.fail(
          new Failure(
            "protocol_error",
            `Cannot process the output of '${command}': ${getErrorMessage(error)}`,
            { cause: error },
          ),
        )
      }
    })
    child.stdout.on("data", (chunk: Buffer) => lines.push(chunk))
    child.stdout.on("end", () => {
      lines.flush()
      this.#limitExitAfterOutput(command)
    })
    child.stderr.setEncoding("utf8")
    child.stderr.on("data", (chunk: string) => this.addDiagnostics(chunk))
    // Writing to an agent that has just exited fails; `exited` reports the cause.
    for (const stream of [child.stdin, child.stdout, child.stderr]) stream.on("error", () => {})
    child.on("error", () => {})

    this.exited = new Promise(resolve => {
      child.once("exit", (exitCode, signal) => {
        this.#hasExited = true
        const finish = () => {
          clearTimeout(timer)
          resolve(
            this.#failure ??
              new Failure(
                "agent_failed",
                `The agent exited unexpectedly with ${signal ? `signal ${signal}` : `code ${exitCode}`}.`,
                {
                  exitCode: exitCode ?? undefined,
                  signal: signal ?? undefined,
                },
              ),
          )
        }
        const timer = setTimeout(finish, OUTPUT_DRAIN_MS)
        child.once("close", finish)
      })
    })
  }

  /** The end of what the agent wrote to stderr, and of what it wrote to stdout outside its protocol. */
  get stderr(): string {
    return this.#stderr.trim()
  }

  addDiagnostics(text: string): void {
    this.#stderr = (this.#stderr + text).slice(-STDERR_TAIL_CHARS)
  }

  /** Writes a JSON line; Node.js buffers what the agent is not ready to read. */
  writeJson(value: unknown): void {
    if (this.#child.stdin.writable) this.#child.stdin.write(`${JSON.stringify(value)}\n`)
  }

  endInput(): void {
    this.#child.stdin.end()
  }

  terminate(): void {
    sendSignal(this.pid, "SIGTERM")
  }

  /** Stops the agent because its protocol is broken; `exited` reports the failure. */
  fail(failure: Failure): void {
    this.#failure ??= failure
    void this.stop()
  }

  /** Stops the agent when the work on its message fails: the agent may wait for an answer that will never come. */
  failOnError(work: Promise<unknown>): void {
    work.catch((error: unknown) => {
      this.fail(
        new Failure(
          "protocol_error",
          `Cannot process a message of the agent: ${getErrorMessage(error)}`,
          { cause: error },
        ),
      )
    })
  }

  /**
   * Stops the agent, the members of its group, and the descendants that `ps` shows.
   * Every wait is limited, so a process that cannot be found or does not die even from SIGKILL can survive.
   * `requestExit` asks the agent to exit in its own way before signals do.
   */
  stop(requestExit?: () => void): Promise<void> {
    this.#stopping ??= this.#stop(requestExit)
    return this.#stopping
  }

  async #stop(requestExit?: () => void): Promise<void> {
    // The tree must be read while the agent is alive: its orphans keep no link to it.
    let tree = findProcessTree(await listProcesses(), this.pid)
    if (!this.#hasExited && requestExit) {
      requestExit()
      await this.#waitForExit(REQUESTED_EXIT_MS)
    }
    if (!this.#hasExited) {
      tree = mergeTrees(tree, findProcessTree(await listProcesses(), this.pid))
      this.terminate()
      await this.#waitForExit(SIGTERM_EXIT_MS)
    }
    if (!this.#hasExited) {
      tree = mergeTrees(tree, findProcessTree(await listProcesses(), this.pid))
      sendSignal(this.pid, "SIGKILL")
      await this.#waitForExit(SIGKILL_EXIT_MS)
    }
    await stopSurvivors(tree, this.pid)
    this.#disarmWatchdog()
    // A process that escaped the tree may hold the pipes, which would keep the event loop alive.
    for (const stream of [this.#child.stdin, this.#child.stdout, this.#child.stderr])
      stream.destroy()
    this.#child.unref()
  }

  /** Fails an agent that keeps running without its output, which would leave a turn waiting forever. */
  #limitExitAfterOutput(command: string): void {
    if (this.#hasExited) return
    const timer = setTimeout(
      () =>
        this.fail(
          new Failure("protocol_error", `'${command}' closed its output but did not exit.`),
        ),
      EXIT_AFTER_OUTPUT_MS,
    )
    this.#child.once("exit", () => clearTimeout(timer))
  }

  async #waitForExit(timeoutMs: number): Promise<void> {
    const controller = new AbortController()
    await Promise.race([
      this.exited,
      delay(timeoutMs, undefined, { signal: controller.signal }).catch(() => {}),
    ])
    controller.abort()
  }
}

function createStartFailure(command: string, error: unknown): Failure {
  return (error as NodeJS.ErrnoException).code === "ENOENT"
    ? new Failure(
        "agent_not_found",
        `Command '${command}' is not found. Install the agent, add it to PATH, or pass its path as \`executable\`.`,
        { cause: error },
      )
    : new Failure(
        "agent_failed",
        `Command '${command}' failed to start: ${getErrorMessage(error)}`,
        { cause: error },
      )
}

function mergeTrees(
  tree1: readonly ProcessEntry[],
  tree2: readonly ProcessEntry[],
): ProcessEntry[] {
  return [...new Map([...tree1, ...tree2].map(entry => [entry.pid, entry])).values()]
}

/** Stops what is left of the tree after the exit of its root. */
async function stopSurvivors(tree: readonly ProcessEntry[], root: number): Promise<void> {
  // Members of the group that started after the last look at the tree still belong to it.
  const find = async () => {
    const processes = await listProcesses()
    return mergeTrees(
      findSurvivors(processes, tree),
      processes.filter(({ pid, groupId }) => groupId === root && pid !== root),
    )
  }
  let survivors = await find()
  for (const { pid } of survivors) sendSignal(pid, "SIGTERM")
  // The group gets its signals apart from the list, which is empty without `ps`.
  sendSignal(-root, "SIGTERM")
  for (
    let waited = 0;
    (survivors.length > 0 || hasProcesses(root)) && waited < SURVIVORS_EXIT_MS;
    waited += 100
  ) {
    await delay(100)
    survivors = await find()
  }
  for (const { pid } of survivors) sendSignal(pid, "SIGKILL")
  sendSignal(-root, "SIGKILL")
}

/**
 * Starts a shell that kills the process group once the current process is gone, however it died, and returns a function that stops the shell.
 * The shell learns that from the end of its input, which the operating system closes.
 */
async function startWatchdog(groupId: number): Promise<() => void> {
  const watchdog = spawn(
    "/bin/sh",
    [
      "-c",
      'while read -r _; do :; done; kill -TERM "-$0" 2>/dev/null; sleep 2; kill -KILL "-$0" 2>/dev/null',
      String(groupId),
    ],
    // A group of its own keeps Ctrl+C in the terminal from killing the watchdog together with the current process.
    { stdio: ["pipe", "ignore", "ignore"], detached: true },
  )
  // Without a process ID, the start has failed: the wait rejects with the error, and `stdin` can be missing.
  if (watchdog.pid === undefined) await once(watchdog, "spawn")
  watchdog.on("error", () => {})
  watchdog.stdin.on("error", () => {})
  watchdog.unref()
  ;(watchdog.stdin as Socket).unref?.()
  return () => {
    // The shell must be dead before its input ends.
    watchdog.kill("SIGKILL")
    watchdog.stdin.destroy()
  }
}
