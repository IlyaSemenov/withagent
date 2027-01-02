# Claude Code protocol

The adapter runs `claude -p` with `stream-json` in both directions.
The statements below were checked with Claude Code 2.1.358.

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

In an isolated session:

- `--safe-mode` turns off the instructions, the automatic memory, hooks, skills, and plugins, but keeps the model and the login of the settings.
  Versions that do not know the option exit with an error.
- The settings of the user are loaded, because `model` and `apiKeyHelper` are there.
  The safe mode still adds their `language` to the system prompt, so the adapter overrides it.
- Claude Code replaces `@path` in a prompt with the content of the file even without tools; `CLAUDE_CODE_DISABLE_ATTACHMENTS` prevents it.
- Claude Code answers a prompt that starts with one of its commands by itself, even with `--disable-slash-commands`, so the adapter puts a line break before the slash.
- Without `--name`, Claude Code sends the prompt to a model once more to name the session.
- The settings that an organization manages cannot be turned off.

With `--json-schema`, the model answers through the tool `StructuredOutput`:

- Claude Code validates the input of the tool and returns the errors to the model; after five wrong answers, the turn fails with `error_max_structured_output_retries`.
- The model can also answer with plain text; the turn then completes without `structured_output`, and the adapter fails it.
- The schema is fixed when the process starts.
  A `$schema` other than draft 7 is rejected, so the session removes it from the schemas for all agents.
- Claude Code refuses to start with a keyword that it does not know, such as `prefixItems`, and the adapter reports that as `invalid_options`.
- `format` is accepted, but not checked.
