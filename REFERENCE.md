# withagent reference

This document covers the details of the command and the API; start with the [README](README.md).

## Command

### Pass the prompt

The prompt comes from the argument, from stdin, or from both:

```sh
withagent codex "Why does the build fail?"
withagent codex < prompt.md
git diff | withagent codex "Review this diff"
```

When you pass an argument, withagent also reads stdin to its end, unless it is a terminal.
If a script needs only the argument, redirect stdin from `/dev/null`: an open pipe that nobody writes to would block the run.

If a prompt might start with a dash, pass it through stdin so withagent does not mistake it for an option.

### Use the output in a script

With `--json`, stdout always gets one object, even when the run fails:

```jsonc
{ "ok": true, "agent": "codex", "sessionId": "…", "text": "…", "usage": { "inputTokens": 5120, "outputTokens": 340 } }
{ "ok": false, "error": { "code": "timeout", "message": "…", "agent": "codex", "sessionId": "…", "partialText": "…" } }
```

On success, the object has the fields of the [result](#read-the-result) without `raw`.
On failure, `error` has the [`code`](#handle-errors) and `message` and, when they are known, `agent`, `sessionId`, `partialText`, `stderr`, `exitCode`, and `signal`.

With `--jsonl`, the last line is the same object plus `"type": "result"`, and the lines before it are [events](#follow-the-progress) without `raw`.

The exit code tells the outcome in every output format:

- `0`: the agent has answered, even if a timeout or a signal came just before the answer.
- `1`: the run failed.
- `2`: the command line is wrong, or the agent does not support an option.
- `124`: the timeout has passed.
- `130`, `143`: the run was stopped with SIGINT or SIGTERM.

## Agent options

Pass these options to `execute` or `createSession`, or as flags of the command; `env` is available only in code.

The agent works in the current directory unless you pass `cwd`.

### Choose the model

Pass `model` and `effort` in the agent's own terms:

| Agent      | `model`            | `effort`              |
| ---------- | ------------------ | --------------------- |
| `claude`   | Value of `--model` | Value of `--effort`   |
| `codex`    | Model name         | Reasoning effort      |
| `opencode` | `provider/model`   | Variant of the model  |
| `pi`       | Value of `--model` | Value of `--thinking` |

Without them, a new conversation uses the agent's configuration.
Pass them again when you resume: without them, some agents restore those of the conversation, and others use their configuration.

### Choose the executable

To run another version of the agent or a wrapper script, pass `executable`, a name to find in `PATH` or a path:

```ts
await execute({
  agent: "codex",
  executable: "/opt/codex-nightly/bin/codex",
  prompt: "Review the last commit.",
})
```

A relative path starts from the current directory of your process, not from `cwd`.

### Pass native options

For everything else, pass arguments of the agent's command in `nativeArgs`, or after `--` in the shell:

```sh
withagent claude "Review the last commit" -- --add-dir ../shared
```

They can override what withagent sets, including the permissions.

`env` adds environment variables to those of your process; `undefined` removes one.

## Permissions

Choose a mode in `permissions`:

- `native`, the default: what your agent configuration allows.
  What the agent would ask you about is denied, unless you [decide in code](#approve-actions).
- `read-only`: the agent cannot change files in `cwd`, whatever your configuration allows.
  For OpenCode and pi, the call fails with `unsupported`.
- `full`: the agent does not ask for approval.
  What your configuration explicitly forbids can stay forbidden.
  pi, which never asks, also trusts the settings and extensions of the project in this mode.

The exported `agents` object tells what each agent supports, such as `agents.pi.permissions`, and has a name to show to people, such as `Claude Code` in `agents.claude.title`.

### Limits of the read-only mode

The mode uses the sandbox of the agent.
It protects your files from the agent's initiative rather than from an attacker:

- Commands still run and can use the network.
- Your hooks still run.
- Temporary directories may stay writable.

The mode turns off MCP servers, because they run outside the sandbox.
On Linux, the sandbox of Claude Code needs [its dependencies](https://code.claude.com/docs/en/sandboxing).

### Approve actions

To decide on what the agent asks about in the `native` mode, pass `onPermissionRequest`:

```ts
await execute({
  agent: "claude",
  prompt: "Run the tests and fix the failures.",
  onPermissionRequest: ({ tool, description }) =>
    tool === "Bash" && description === "npm test" ? "allow" : "deny",
})
```

`tool` depends on the agent, such as `Bash` for Claude Code, and `command` or `file_change` for Codex.
For approval requests of MCP tools in Codex, `tool` identifies only the server, as `mcp:<server>`, so a handler that checks only this name allows every tool of that server.
After a denial, the agent continues without the action.

Actions that your configuration of the agent allows by itself do not reach the handler; in the auto mode of Claude Code, these are the ones that its classifier approves.
The automatic approval review of Codex is turned off when there is a handler.
pi does not support this option.

## Isolated sessions

To use the agent as a language model, pass `isolated`, and your instructions as `systemPrompt`:

```ts
const { text } = await execute({
  agent: "claude",
  isolated: true,
  systemPrompt: "Translate the text into French. Answer only with the translation.",
  prompt: "Save changes?",
})
```

```sh
withagent claude --isolated --system-prompt "Translate the text into French." "Save changes?"
```

In such a session, the agent:

- has no tools, so the model cannot run commands, read files, or use the network, whatever the prompt asks for;
- ignores the instructions, memory, skills, MCP servers, hooks, extensions, and plugins of the user and the project;
- does not save the conversation: it continues between the prompts of one session, but cannot be resumed.

Your login, model, reasoning effort, and model providers are those of your configuration, as in any other session.
If your configuration gets the credentials with a command, such as `apiKeyHelper` of Claude Code, the agent runs it.
`resume`, `permissions`, and `onPermissionRequest` do not apply, so the call rejects them.
An agent whose version cannot be isolated fails with `unsupported`.

Some things still come from outside the call:

- Claude Code, OpenCode, and pi ignore a model that is set in the configuration of the project rather than in yours.
- The agent can tell the model facts of its own, such as the date and the working directory.
- The policies that an organization manages on the computer still apply; OpenCode fails with `unsupported` when they add MCP servers, instructions, or plugins.
- `nativeArgs` and `env` can turn back on what the isolation turns off.

Without `systemPrompt`, the model gets no instructions.
`systemPrompt` works only in an isolated session.

## Sessions

A session runs one turn at a time; open several sessions to work in parallel.
`session.state` is `idle`, `busy`, or `closed`.

`session.close()` stops the agent and the processes that the agent started, such as a development server.
A process that has detached itself from the agent, as daemons do, can survive.
A command can also survive if the agent crashes or `ps` is unavailable, as in some minimal containers.

If your process dies without closing the session, even from SIGKILL, the agent is stopped too, but a command that it was running can survive.

Conversations stay in the agent's own storage, so you can resume one after its session is closed, unless the session was [isolated](#isolated-sessions).

## Read the result

`execute` and `session.send` return the same result:

```ts
const result = await execute({ agent: "codex", prompt: "Review the last commit." })

result.text // The final answer, without what the agent wrote between tool calls.
result.sessionId // Pass it as `resume` to continue the conversation.
result.usage // { inputTokens, outputTokens } of this turn, when the agent reports them.
```

`text` is empty when the agent completes the turn without a final message.
The input tokens include those of the prompt cache, and the output tokens include reasoning.

`result.raw` holds the agent's own record of the turn, with details such as cost; its shape depends on the agent and its version.
It is `undefined` when an extension of pi has handled the prompt without the model.

### Get structured data

To get data instead of prose, pass a JSON Schema as `outputSchema` to `execute` or `createSession`, and read `output`:

```ts
const { output } = await execute({
  agent: "claude",
  permissions: "read-only",
  outputSchema: {
    type: "object",
    properties: { files: { type: "array", items: { type: "string" } } },
    required: ["files"],
    additionalProperties: false,
  },
  prompt: "Which files lack tests?",
})
```

In the shell, pass the path of a file with the schema, and the answer is printed as JSON:

```sh
withagent claude --permissions read-only --output-schema files.schema.json "Which files lack tests?"
```

The schema applies to every answer of a session, and `text` is the same answer as JSON.
When the agent does not give such an answer, the call fails with `invalid_output`, and the session accepts the next prompt.

The agent enforces the schema, not withagent, and each agent accepts its own subset of JSON Schema, always with an object at the root:

- Claude Code checks the answer and lets the model correct it a few times.
  Each rejected answer is reported as a `warning` event.
  It does not check `format`.
- Codex passes the schema to OpenAI, which constrains the model.
  OpenAI requires every property to be in `required`, and `additionalProperties: false` in every object.
  With another model provider in your configuration, the call fails with `unsupported`, because the provider may ignore the schema.
  If you have set `openai_base_url` in Codex, that server must enforce the schema instead.
- OpenCode and pi cannot enforce a schema, so the call fails with `unsupported`.
  `agents[agent].outputSchema` tells in advance whether the agent can enforce one, but not whether your provider in Codex can.

In TypeScript, `output` gets its type from that of the schema: here, `{ files: string[] }`.
Write the schema in the call, as above, or declare it `as const`, so that its type keeps the values.
What the type of the schema does not tell, such as the target of a `$ref` or a schema from a file, is `unknown` in `output`; check it with your validation library.

## Follow the progress

Pass `onEvent` to `execute` or `session.send`:

```ts
await execute({
  agent: "codex",
  prompt: "Fix the failing test.",
  onEvent(event) {
    if (event.type === "text") process.stdout.write(event.text)
    if (event.type === "tool_start") console.log(`\n> ${event.name}`)
  },
})
```

The events come in order, the first one is `session`, and none comes after the call settles:

- `session`: the `sessionId`, known before the agent starts to work.
  For a new conversation, the agent may not have saved it yet: if the agent stops right after this event, resuming can fail with `session_not_found`.
- `text`: the next piece of a message; `messageId` tells messages apart.
  Take the answer from the result, because the agent also writes messages while it works.
- `reasoning`: the next piece of the model's reasoning, when the agent shows it.
- `tool_start`, `tool_end`: a tool call, with the same `callId` in both.
- `warning`: something that you may want to know, such as a denied action or a retried request.

An error thrown in `onEvent` or `onPermissionRequest` cancels the turn, and the call fails even if the agent has already answered.
withagent does not wait for an async `onEvent`: its rejection cancels the turn only while the turn is running, and is ignored later.

## Stop a turn

Pass `timeoutMs`, an abort `signal`, or both:

```ts
const controller = new AbortController()

await execute({
  agent: "codex",
  prompt: "Refactor the parser.",
  timeoutMs: 15 * 60_000,
  signal: controller.signal,
})
```

A turn has no timeout by default.
Set one for unattended runs: Claude Code, for example, retries a request with wrong credentials for several minutes before it fails; withagent reports each retry as a `warning` event.

The start of the agent is limited to one minute by default.
Set `startupTimeoutMs` in `execute` or `createSession` to change this limit.

What the limits cover depends on the call:

- `execute`: the start of the agent and the turn.
- `session.send`: the turn.
- `createSession`: only the start of the agent; it takes `signal`, but not `timeoutMs`.
- `--timeout` of the command, such as `90s`, `15m`, or `1h`: the wait for stdin and the whole run.

The agent then gets a few seconds to stop, so the call can take longer than the timeout:

- When the agent finishes the answer during this time, the call returns it instead of failing.
- When the agent stops, the session accepts the next prompt.
- When the agent does not stop, it is killed and the session closes; you can still resume the conversation.
- When the agent turns out to have switched to another conversation, the session closes, and an answer from that conversation is not returned.

## Handle errors

Every failure is an `AgentError` with a `code`:

```ts
import { AgentError, execute } from "withagent"

try {
  await execute({ agent: "codex", prompt: "Review the last commit.", timeoutMs: 60_000 })
} catch (error) {
  if (error instanceof AgentError && error.code === "timeout")
    console.log(error.sessionId, error.partialText)
  else throw error
}
```

| Code                | Meaning                                                                                                |
| ------------------- | ------------------------------------------------------------------------------------------------------ |
| `invalid_options`   | An option has a wrong value                                                                            |
| `unsupported`       | The agent does not support an option                                                                   |
| `agent_not_found`   | The agent is not installed, or its command is not found                                                |
| `auth_required`     | The agent is not logged in, or its credentials are wrong                                               |
| `session_not_found` | The conversation to resume is missing, or belongs to another directory (OpenCode, pi)                  |
| `session_mismatch`  | The agent has switched to another conversation; the session is closed                                  |
| `session_busy`      | Another turn of the session is running                                                                 |
| `session_closed`    | The session was closed, or its agent has exited                                                        |
| `timeout`           | The agent did not start, the turn did not complete, or the prompt of the command did not come, in time |
| `cancelled`         | The `signal` was aborted, or a callback threw; see `cause`                                             |
| `protocol_error`    | withagent does not understand the agent, whose version may be too new                                  |
| `invalid_output`    | The agent did not give an answer for the `outputSchema`                                                |
| `agent_failed`      | The agent reported another failure or exited; see `message` and `stderr`                               |

When they are known, the error also has the `sessionId` of the conversation, the `partialText` written before the failure, and the end of the agent's `stderr`.
In a session, `stderr` covers all the turns, so it can be about an earlier one.

## Test your application

To test your application without starting agents, let it accept `createSession` or `execute` as a parameter, and pass the function that `createTestAgents()` returns:

```ts
import { createTestAgents } from "withagent/testing"

test("asks again when the review is not JSON", async () => {
  const agents = createTestAgents({
    respond: ({ turn }) => (turn === 1 ? "Looks good!" : '{"verdict":"approve"}'),
  })

  const review = await reviewChanges({ createSession: agents.createSession })

  expect(review.verdict).toBe("approve")
  expect(agents.sessions[0]?.options.permissions).toBe("read-only")
  expect(agents.sessions[0]?.prompts).toHaveLength(2)
  expect(agents.sessions[0]?.state).toBe("closed")
})
```

`respond` gets the `prompt`, its number in the session as `turn`, the `agent`, the `sessionId`, and the `options` of the session.
It returns the text of the answer, or an object with `text` and, optionally, `usage` and `raw`.
When the session has an `outputSchema`, return the answer as JSON; it is parsed into `output`, but not checked against the schema.

`sessions` lists the sessions in the order of their opening, including those of `execute`.
Call `reset()` to forget them when several tests share the agents.

The session itself is the real one, so timeouts, cancellation, approvals, and the `permissions` and `outputSchema` that an agent supports work as usual.
The values of `resume`, `model`, `effort`, `nativeArgs`, `executable`, and `cwd` are not checked against a real agent or your system, and neither is the model provider for an `outputSchema`.

### Test a failure

Throw an `AgentError` from `respond` to fail a turn.
Throw it from `onOpen` to keep a session from opening:

```ts
const agents = createTestAgents({
  onOpen({ resume }) {
    if (resume) throw new AgentError("session_not_found", "The conversation is missing.")
  },
  respond() {
    throw new AgentError("agent_failed", "The model is overloaded.", { stderr: "HTTP 529" })
  },
})
```

The session adds its details, such as `sessionId`, to the error.
A session from `createSession` stays open after a failed turn, unless the code is `session_closed`, `session_mismatch`, or `protocol_error`, or the error has an `exitCode` or a `signal`, as when an agent exits.
If `onOpen` fails or times out, `sessions` contains a closed session; a call rejected because of its options leaves none.
Any other error that `respond` throws, such as a failed assertion, reaches the application as the `cause` of a `protocol_error`.

To test a timeout, return a promise that never settles from `respond`, and let your application pass a short `timeoutMs`.

### Test progress and approvals

The second argument of `respond` lets the agent act before it answers:

```ts
const agents = createTestAgents({
  async respond(_, { emit, requestPermission }) {
    emit({ type: "reasoning", text: "The tests must pass first." })
    const decision = await requestPermission({ tool: "Bash", description: "npm test" })
    return decision === "allow" ? "All tests pass." : "I could not run the tests."
  },
})
```

If `respond` emits no `text` events, the agent emits one with the answer, or with the `partialText` of the error, unless that text is empty.

### Test an answer after the timeout

A stopped turn ends without waiting for `respond`, and what `respond` does later has no effect.
To simulate an agent that [finishes its answer while it is being stopped](#stop-a-turn), resolve the promise in an `abort` listener:

```ts
const agents = createTestAgents({
  respond: (_, { signal }) =>
    new Promise(resolve => {
      signal.addEventListener("abort", () => resolve("Done"))
    }),
})
```

### Test a command or a server

To test a program that runs in a process of its own, such as a command or a development server, start the agents with `serveTestAgents()` and add `env` to the environment of the program:

```ts
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { serveTestAgents } from "withagent/testing"

test("prints the review", async () => {
  await using agents = await serveTestAgents({ respond: () => "Looks good!" })

  const { stdout } = await promisify(execFile)("node", ["review.js"], {
    env: { ...process.env, ...agents.env },
  })

  expect(stdout).toContain("Looks good!")
  expect(agents.sessions[0]?.state).toBe("closed")
})
```

With these variables, every call of withagent in the program gets its answers from `respond`, and so does the `withagent` command.
The options of `serveTestAgents`, `sessions`, and `reset()` are those of `createTestAgents`.

- Start the program asynchronously, such as with `execFile` rather than `execFileSync`: the answers come from the process of the test.
- If the program exits without closing its sessions, such as after `SIGKILL` or `process.exit()`, call `agents.close()` before you check `sessions`.
- The processes exchange JSON: `raw` and events must fit in it, the `options` in `sessions` lack `signal` and `onPermissionRequest`, which still work in the program, and an error from `respond` loses its `cause`.
- After `close()`, calls in the program fail; they never start a real agent.
