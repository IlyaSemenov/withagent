# Claude Code protocol

The adapter runs `claude -p` with `stream-json` in both directions.
The statements below were checked with Claude Code 2.1.354.

- The adapter chooses the ID of a new conversation and passes it as `--session-id`.
- Claude Code reports a missing conversation in reply to the `initialize` control request, before it gets a prompt.
- Claude Code runs turns of its own, such as after a background task ends, and their `result`, even a failed one, looks like that of the prompt.
  The adapter sends the prompt with a `uuid` and ignores the messages and results until `command_lifecycle` reports this `uuid` as `started`.
  It answers control requests at any time, and the turn also ends when its own `uuid` is reported as `cancelled`.
- `--permission-prompt-tool stdio` turns approvals into `can_use_tool` control requests.
- A request that fails with 401 is retried for minutes with `api_retry` messages, which become warnings.
- An unknown `--effort` is ignored with a message on stderr.

In the read-only mode, only Bash runs in the sandbox of Claude Code.
So the adapter leaves only Bash and the tools that cannot write, ignores the configured MCP servers, and denies writes to `cwd` in the sandbox.
`failIfUnavailable` makes Claude Code fail instead of running without a sandbox.
