import type { AgentName, PermissionMode } from "./types.ts"

/** What an agent supports. */
export interface AgentCapabilities {
  /** Permission modes that the agent can enforce; opening a session with another one fails with `unsupported`. */
  readonly permissions: readonly PermissionMode[]
  /** Whether the agent can ask for approval, so that `onPermissionRequest` works. */
  readonly permissionRequests: boolean
}

/** The supported agents and their capabilities. */
export const agents: Readonly<Record<AgentName, AgentCapabilities>> = {
  claude: { permissions: ["native", "read-only", "full"], permissionRequests: true },
  codex: { permissions: ["native", "read-only", "full"], permissionRequests: true },
  opencode: { permissions: ["native", "full"], permissionRequests: true },
  pi: { permissions: ["native", "full"], permissionRequests: false },
}
