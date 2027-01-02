# Codex protocol

The adapter runs `codex app-server`, which speaks JSON-RPC.
The statements below were checked with Codex 0.180.0.

- **A resumed thread keeps the permissions that it last ran with and ignores those of the command line and the configuration.**
  A thread that ran with full access would silently keep it in the read-only mode, so the adapter states the approval and sandbox policies in every `turn/start` of a resumed thread.
  In the `native` mode, it reads what the configuration resolves to from an ephemeral thread.
  A new thread in this mode gets the configuration by itself, so its turns state no policies.
- With `approvals_reviewer = "auto_review"` in the configuration, a model approves the requests and the host never sees them.
  In the `native` mode, the adapter sets the reviewer to `user` when the caller has a handler; without one, the configuration decides.
  The other modes never ask for approval.
- Codex can announce another turn of the thread, so only the reply to `turn/start` tells the ID of the turn that answers the prompt.
  The adapter keeps the notifications of the thread that come before the reply and then handles those of this turn.
- MCP servers run outside the sandbox, so the read-only mode disables each of them by its name from `config/read`.
- Subagents report their work in threads of their own, so the adapter filters the notifications about the work on a prompt by both the thread and the turn.
- `warning` and `configWarning` do not belong to a turn, so the adapter reports them at once.
- `thread/tokenUsage/updated` is repeated on a resume and on an interruption with the same total, so the adapter counts it only when the total of its own thread changes.
- A missing thread has no error code of its own; the adapter recognizes the message.
- `outputSchema` of `turn/start` reaches the provider of the model as a strict format of the answer; Codex itself does not check the answer.
  Another provider may ignore it, so the adapter accepts a schema only when the thread reports the built-in provider `openai`.
  It cannot see that `openai_base_url` points this provider to another server.

An isolated session is an ephemeral thread with `isolatedDynamicTools`, an experimental option that requires the capability `experimentalApi`:

- Together with an empty list of `environments`, it leaves the thread without tools, MCP servers, skills, hooks, and `notify`.
- It requires explicit `baseInstructions` and `developerInstructions`, which replace those of Codex, the configuration, and `AGENTS.md`.
- Versions before 0.179 ignore it and start an ordinary thread, so the adapter requires `isolatedDynamicTools` in the reply.
