# pi protocol

The adapter runs `pi --mode rpc`.
The statements below were checked with pi 1.11.0.

- `--session` also accepts a part of an ID and a path, and pi creates a conversation for a missing path, so the adapter compares the ID that `get_state` returns and requires earlier messages.
- pi reports a conversation that it cannot open only on stderr, with exit code 0 when the conversation belongs to another directory.
- A turn ends at `agent_settled`; after `agent_end`, pi may still retry, compact, or handle a queued message.
- An extension can handle the prompt without running the model; such a turn completes with an empty answer.
- An extension can open another conversation at any time, such as by a command of its own, and pi does not report it.
  The adapter asks `get_state` for the ID before every prompt and after every completed turn.
  A switch between the reply and the prompt is found only after the turn.
- An extension can shut pi down as soon as the turn ends, before the reply to `get_state`; the adapter then returns the answer without this check.
- An extension can also end the turn right after a tool call; the text before the call is not an answer, so the answer is empty.
- Without `--model` and `--thinking`, a resumed conversation keeps its own.
- Provider errors are text that starts with the HTTP status.
- pi has no approvals and no sandbox, so the adapter supports neither `onPermissionRequest` nor the read-only mode.
  `--approve` of the `full` mode trusts the extensions and settings of the project.
