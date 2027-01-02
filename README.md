# withagent

Run Claude Code, Codex, OpenCode, and pi through a single CLI and TypeScript API.
withagent uses your existing installations, credentials, settings, and conversations.

```sh
npx withagent codex --permissions read-only "How do I run a single test?"
```

```ts
import { execute } from "withagent"

const { text, sessionId } = await execute({
  agent: "codex",
  permissions: "read-only",
  prompt: "How do I run a single test?",
})
```

## Install

```sh
npm install withagent          # To use it in code
npm install --global withagent # To use the command everywhere
```

withagent runs on Node.js 22.18 or newer and Bun 1.5 or newer, on macOS and Linux.
The package is ESM only, and its types require TypeScript 6.0 or newer.

Install the agents separately, and log in to them; withagent finds `claude`, `codex`, `opencode`, and `pi` in `PATH`.
It is tested with Claude Code 2.1.358, Codex 0.180.0, OpenCode 1.19.6, and pi 1.11.0.

## In the shell

Pass an agent and a prompt, and pipe in what the prompt is about:

```sh
git diff | withagent claude --permissions read-only "Review this diff" > review.md
```

Only the final answer goes to stdout.
The session ID and warnings go to stderr.

To ask a follow-up question, pass the session ID:

```sh
withagent claude --permissions read-only --resume 5f0c1e52-6c0e-4d8e-9a55-0f6f3c1f7a10 "How would you fix the first problem?"
```

In scripts, use `--json` or `--jsonl` for [output that a program can read](REFERENCE.md#use-the-output-in-a-script).
See `withagent --help` for all options.

## In code

`execute` runs one prompt and stops the agent.
To continue the conversation later, even in another process, pass its `sessionId` as `resume`:

```ts
const { text: followUp } = await execute({
  agent: "codex",
  resume: sessionId,
  permissions: "read-only",
  prompt: "How do I run it in watch mode?",
})
```

If the agent does not have this conversation, the call fails with `session_not_found` rather than starting a new one.
The permissions do not carry over, so pass them every time.
Claude Code and Codex continue a conversation in any directory, and OpenCode and pi only where it started.

To keep the agent running between prompts, open a session:

```ts
import { createSession } from "withagent"

await using session = await createSession({ agent: "claude", permissions: "read-only" })

const review = await session.send("Review the last commit.")
const fix = await session.send("Suggest a fix for the first problem.")
```

`await using` works in Bun, in Node.js 24 or newer, and in code that a build step compiles for older versions.
Elsewhere, call `await session.close()` in a `finally` block.

## Permissions

By default, the agent may do whatever your agent configuration allows, which can include changing files.
Actions that require approval are denied, but you can [handle approval requests in code](REFERENCE.md#approve-actions).
**pi never asks, so it runs every command.**

Pass `permissions` to change that:

- `read-only`: the agent cannot change files in its working directory, but can run commands and use the network.
  Only Claude Code and Codex support it.
  It protects against accidental changes, [not malicious behavior](REFERENCE.md#limits-of-the-read-only-mode).
- `full`: the agent does not ask for approval.
  pi also trusts the settings and extensions of the project, so do not use it in a project that you do not trust.

## Structured requests

To use the agent as a language model, such as to translate or classify texts in a tool of your own, isolate the session and describe the answer with a JSON Schema:

```ts
const { output } = await execute({
  agent: "codex",
  isolated: true,
  systemPrompt: "Classify the support request.",
  outputSchema: {
    type: "object",
    properties: { topic: { type: "string", enum: ["billing", "bug", "other"] } },
    required: ["topic"],
    additionalProperties: false,
  },
  prompt: "I was charged twice.",
})
// output.topic: "billing" | "bug" | "other"
```

An `isolated` agent uses your login and your usual model, but has no tools, ignores your instructions and extensions, and does not save the conversation.

Such requests often do not need the model that you use for coding.
Try a simpler one with a low reasoning effort, which can be faster and cheaper:

```ts
const { text } = await execute({
  agent: "claude",
  model: "sonnet",
  effort: "low",
  isolated: true,
  systemPrompt: "Translate the text into French.",
  prompt: "Save changes?",
})
```

Only Claude Code and Codex support `outputSchema`.
Each of the two options, `isolated` and `outputSchema`, also works without the other.

## Reference

- [Command](REFERENCE.md#command): input, JSON output, and exit codes.
- [Agent options](REFERENCE.md#agent-options): the model, the reasoning effort, the executable, and native arguments.
- [Permissions](REFERENCE.md#permissions): the limits of each mode and approval in code.
- [Isolated sessions](REFERENCE.md#isolated-sessions): what stays from your configuration, and what the agent still tells the model.
- [Sessions](REFERENCE.md#sessions): parallel work and what stops with the agent.
- [Result](REFERENCE.md#read-the-result): the answer, token usage, and the agent's own record.
- [Structured data](REFERENCE.md#get-structured-data): which schemas work and who enforces them.
- [Progress](REFERENCE.md#follow-the-progress): messages and tool calls while the agent works.
- [Timeouts and cancellation](REFERENCE.md#stop-a-turn).
- [Errors](REFERENCE.md#handle-errors).
- [Testing](REFERENCE.md#test-your-application): test your application without starting agents.
