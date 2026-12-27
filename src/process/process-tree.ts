import { execFile } from "node:child_process"

/** A process of the machine. */
export interface ProcessEntry {
  pid: number
  parentPid: number
  groupId: number
}

/** Lists the processes of the machine, or nothing when `ps` is unavailable. */
export function listProcesses(): Promise<ProcessEntry[]> {
  return new Promise(resolve => {
    try {
      execFile(
        "ps",
        ["-A", "-o", "pid=,ppid=,pgid="],
        { timeout: 2_000, maxBuffer: 16 * 1024 * 1024 },
        (error, stdout) => {
          resolve(error ? [] : parseProcessList(stdout))
        },
      )
    } catch {
      // The runtimes throw some errors instead of passing them to the callback, such as EPERM in a sandbox of macOS, which forbids `ps`.
      resolve([])
    }
  })
}

/** Parses the output of `ps -o pid=,ppid=,pgid=`. */
export function parseProcessList(output: string): ProcessEntry[] {
  return output.split("\n").flatMap(line => {
    const [pid, parentPid, groupId] = line.trim().split(/\s+/).map(Number)
    return pid && parentPid !== undefined && groupId !== undefined
      ? [{ pid, parentPid, groupId }]
      : []
  })
}

/** Finds the members of the process group of `root` and all its descendants, including those that moved to groups of their own, but not `root` itself. */
export function findProcessTree(processes: readonly ProcessEntry[], root: number): ProcessEntry[] {
  const known = new Set([root])
  const tree: ProcessEntry[] = []
  for (let found = true; found;) {
    found = false
    for (const entry of processes) {
      if (known.has(entry.pid) || (entry.groupId !== root && !known.has(entry.parentPid))) continue
      known.add(entry.pid)
      tree.push(entry)
      found = true
    }
  }
  return tree
}

/** Keeps the processes that are still the same: a reused process ID almost never has the same group. */
export function findSurvivors(
  processes: readonly ProcessEntry[],
  previous: readonly ProcessEntry[],
): ProcessEntry[] {
  return previous.filter(({ pid, groupId }) =>
    processes.some(entry => entry.pid === pid && entry.groupId === groupId),
  )
}

/** Tells whether a process group has members. */
export function hasProcesses(groupId: number): boolean {
  try {
    process.kill(-groupId, 0)
    return true
  } catch {
    return false
  }
}

/** Sends a signal to a process, or to a group when `pid` is negative; does nothing when it is gone. */
export function sendSignal(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal)
  } catch {
    // It exited between the lookup and the signal.
  }
}
