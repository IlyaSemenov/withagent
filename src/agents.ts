import type { AgentName, PermissionMode } from "./types.ts"

/** What an agent is called and what it supports. */
export interface AgentCapabilities {
  /** Name to show to people, such as `Claude Code`. */
  readonly title: string
  /** Permission modes that the agent can enforce; opening a session with another one fails with `unsupported`. */
  readonly permissions: readonly PermissionMode[]
  /** Whether the agent can ask for approval, so that `onPermissionRequest` works. */
  readonly permissionRequests: boolean
  /** Whether the agent can enforce the schema of `outputSchema`; Codex can do that only with its built-in provider `openai`. */
  readonly outputSchema: boolean
}

/** The supported agents, their titles and capabilities. */
export const agents: Readonly<Record<AgentName, AgentCapabilities>> = {
  claude: {
    title: "Claude Code",
    permissions: ["native", "read-only", "full"],
    permissionRequests: true,
    outputSchema: true,
  },
  codex: {
    title: "Codex",
    permissions: ["native", "read-only", "full"],
    permissionRequests: true,
    outputSchema: true,
  },
  opencode: {
    title: "OpenCode",
    permissions: ["native", "full"],
    permissionRequests: true,
    outputSchema: false,
  },
  pi: {
    title: "pi",
    permissions: ["native", "full"],
    permissionRequests: false,
    outputSchema: false,
  },
}
