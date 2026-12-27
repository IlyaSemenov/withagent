# Agent protocols

Each adapter speaks the machine protocol of its agent; [a decision](../decisions/agents/agent-protocols.md) compares these protocols with other ways to run the agents.

The protocols are only partly documented and change between versions.
After an update of an agent, run `test:agents` and update the version in the document of the agent and in [README.md](../../README.md#install).

## Agents

- [Claude Code](agent-protocols/claude.md) (`src/adapters/claude.ts`)
- [Codex](agent-protocols/codex.md) (`src/adapters/codex.ts`)
- [OpenCode](agent-protocols/opencode.md) (`src/adapters/opencode.ts`)
- [pi](agent-protocols/pi.md) (`src/adapters/pi.ts`)
