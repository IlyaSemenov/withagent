# Protocols of the agents

withagent runs the installed command of each agent in the mode made for programs: `stream-json` of Claude Code, `app-server` of Codex, `serve` of OpenCode, and `--mode rpc` of pi.
These modes confirm a resumed conversation before a prompt, interrupt a turn without killing the process, ask for approvals if the agent has them, and mark the end of a turn.
Their cost is an adapter for each agent, over protocols that change without notice.

The alternatives:

- The one-shot modes, such as `codex exec` and `opencode run`, need the least code.
  But a session would start a process for every prompt, a turn could only be stopped by a signal, and approvals would be unavailable.
- The SDKs of the agents track the protocols themselves.
  But they add dependencies for every agent, some bring their own copy of the agent instead of the one that the user installed and updates, and each needs an adapter anyway.
- The Agent Client Protocol gives one protocol for all agents.
  But some agents support it only through separate bridges that the user would have to install, and it hides what the adapters rely on, such as the sandbox policy of a turn.

Revisit the choice when every supported command speaks a common protocol itself, including the permissions.
