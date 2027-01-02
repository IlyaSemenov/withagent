# withagent

## 1.2.0

### Minor Changes

- a311fa0: Add `agents[agent].title`, such as `Claude Code`, and name the agent in the error when it is not installed.
- a311fa0: Add the `isolated` and `systemPrompt` options to use an agent as a language model, without tools, instructions, extensions, and saved conversations.
- dc76323: Add `serveTestAgents` to `withagent/testing` to test commands and servers that use withagent in a process of their own.
- a311fa0: Add the `outputSchema` option to get a parsed JSON answer that matches the schema from Claude Code and Codex.

## 1.1.0

### Minor Changes

- ed8b9d7: Add `createTestAgents()` in `withagent/testing` to test your application with replacements for `createSession` and `execute` that start no agents.

## 1.0.0

### Major Changes

- 6681c16: Initial release.
