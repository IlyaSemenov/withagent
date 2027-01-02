# Architecture

withagent runs the command of an agent as a child process, speaks the agent's machine protocol with it, and exposes the same session API for every agent.
Decisions weigh the alternatives to [one options object](decisions/api/one-options-object.md), [the permission modes](decisions/api/permission-modes.md), [isolated sessions](decisions/api/isolated-sessions.md), [structured output](decisions/api/structured-output.md), and [progress through a callback](decisions/api/progress-through-a-callback.md).

## Layers

- `src/cli/` turns the command line into one call of `execute` and prints its events and result.
- `src/session.ts` implements `createSession` and `execute` for every agent: it validates options, enforces deadlines and cancellation, calls the user's callbacks, and turns failures into `AgentError`.
  `execute` opens a session, sends one prompt, and closes the session, so that both calls share all behavior.
- `src/agent-launcher.ts` checks the working directory, starts the process of an agent, and connects it to its adapter.
- `src/testing.ts` is the entry point `withagent/testing`: it implements `AgentLauncher` with callbacks of a test, so it shares the session logic and skips the checks of the adapters.
  `src/testing/` holds the simulated agent, and the server and the launcher that connect it to an application in another process: `createSession` and `execute` use this launcher instead of `src/agent-launcher.ts` while the variable `WITHAGENT_TEST_AGENTS` is set.
  Both sides of the connection are in `src/testing/channel.ts`; the package promises no compatibility between its versions there.
- `src/adapters/` holds an adapter for each agent, which knows its command line and protocol and nothing about deadlines, callbacks, or other agents.
- `src/process/` starts the process, splits its output into lines, and stops the process with what it started, as far as it can be found.

`createSession` and `execute` pass the launcher to the session logic, which knows only its interface, `AgentLauncher` in `src/session.ts`.
The interface between the session, the launcher, and the adapters is `src/adapter.ts`.

To add an agent:

1. Add its name to `AgentName` in `src/types.ts` and its title and capabilities to `src/agents.ts`.
2. Implement `CreateAdapter` in `src/adapters/`, register it in `src/agent-launcher.ts`, and describe its protocol in `contributing/architecture/agent-protocols/`.
3. Add its fake to `tests/fake-agent/`, register the fake in `main.ts` there, and add the setup of the real agent to `tests/agents/real-agents.ts` and its configuration to `tests/agents/isolation.agent-test.ts`.
4. Add it wherever the [user documentation](conventions/documentation/user-documentation.md) lists or compares the agents.

## Session

- One process serves one session, and its adapter keeps the state of one conversation.
- `createSession` resolves only after the agent has confirmed the conversation, so a missing one fails before any prompt is sent.
  An adapter must compare the full ID: some agents accept a part of an ID or a name.
- When the agent turns out to have another conversation open, the session closes, and the turn fails with `session_mismatch` unless a stop was already requested.
  If the agent can switch the conversation by itself, the adapter must return the ID reported by the agent after the turn.
- An adapter must attribute the end of a turn to the prompt that started it.
  Agents also report the ends of interrupted turns, of turns of subagents, and of turns that they start themselves.
- An adapter must settle `Turn.outcome` only when the agent is ready for the next prompt.
  An agent that exits before that fails the turn, unless the adapter settles a complete answer in `Turn.onExit`, which is not called after a broken protocol.
  The session still discards such an answer when `close()` has caused the exit.
- A turn must not subscribe to a promise that lives as long as the session, such as `RunningAgent.exited`: the subscription would keep the result of the turn in memory until the agent exits.
- Anything that an adapter throws while it reads the output stops the agent with `protocol_error`: after an unread record, the end of the turn may never be recognized.
- An adapter must answer every question of the agent, such as an approval request or a dialog, because the agent waits for the answer.
  Run the asynchronous handling of a message through `AgentProcess.failOnError`, which stops the agent when the answer cannot be delivered.
  The session decides on approvals; an adapter declines the questions that only a person can answer.

### Isolation

An isolated session must not run tools, load the instructions or extensions of the user and the project, or save the conversation.
It must keep the login, the model, the reasoning effort, and the model providers of the user, so that it differs from an ordinary session only in what the isolation is for.
The commands by which the user gets credentials, such as `apiKeyHelper` of Claude Code, are a part of the login.

- An adapter must fail with `unsupported` unless the agent confirms the isolation or refuses to start without it; an agent that may ignore an option needs a check of its version or of its reply.
- An adapter must keep the agent from interpreting the prompt and the system prompt, such as running a command in them or reading a file that they name.
- `tests/agents/isolation.agent-test.ts` plants words and commands in the configuration of the installed agents, and checks that an ordinary session meets them and an isolated one does not.
  When an agent gets a new source of instructions or extensions, add it there.

### Structured output

An adapter passes `outputSchema` to the agent, which must enforce it, and returns the answer as JSON in `text`; the session parses it into `output`.
The means by which the agent gets the answer, such as a tool, must not appear in the events as a tool call.
An adapter of an agent that can complete a turn without checking the answer must fail such a turn with `invalid_output`, and a session in which nothing would check it, such as because of the model provider, with `unsupported`.

### Stopping a turn

A timeout, an abort, an error of a callback, and `close()` all make a request to stop the turn; the first one determines the error.
When a callback throws on the first event, `session`, the prompt is not sent.
A rejected promise of an async callback prevents that only if the adapter is still waiting for something else, after which it must check `TurnHost.isStopping`.

`close()` stops the process at once, and the session is closed whatever the agent does.
For the other reasons:

1. The adapter interrupts the turn by the means of the agent.
2. If the turn ends within `INTERRUPT_GRACE_MS` in the same conversation, the session stays usable.
   A completed answer is returned even after a timeout or an abort, but not after an error of a callback, nor when `close()` follows.
3. Otherwise the process is stopped and the session closes.

## Processes

- The agent leads a process group of its own, so Ctrl+C in a terminal reaches only the host, which then stops the agent in order.
- `AgentProcess.stop` asks the agent to exit, then sends SIGTERM, then SIGKILL.
  A busy agent gets SIGTERM at once, because it would first finish its turn.
- An agent that closes its stdout must exit shortly after that; otherwise it is stopped with `protocol_error`, because a turn would wait forever.
- Agents run commands in groups of their own, so the group of the agent does not cover them.
  `stop` reads the process tree from `ps` before each step and then stops what is left of it.
  A process that has left both the group and the tree before that, such as a daemon, can survive.
  Commands in groups of their own can also survive when the agent crashes or `ps` is unavailable: minimal containers may lack it, and sandboxes of macOS forbid it.
  The process group of the agent gets the signals in any case.
- An adapter that needs temporary files for the process creates them with `createTemporaryDirectory` and removes them in `dispose`, which the launcher calls once the process is gone or has failed to start.
  They stay when the host dies.
- A watchdog runs `/bin/sh` and waits for the end of its input.
  When the host dies without a chance to clean up, the watchdog kills the process group of the agent.
  When it cannot start, the agent is stopped and the session does not open.
  It does not see the tree, so commands in groups of their own depend on the agent to stop them.
- Windows has neither process groups nor `ps`, so it is not supported; [a backlog item](../backlog/windows.md) tracks it.

## Parts

- [Agent protocols](architecture/agent-protocols.md) (`src/adapters/`): how each adapter drives its agent, and the behavior of the agents that it works around.
  - [Claude Code](architecture/agent-protocols/claude.md) (`src/adapters/claude.ts`)
  - [Codex](architecture/agent-protocols/codex.md) (`src/adapters/codex.ts`)
  - [OpenCode](architecture/agent-protocols/opencode.md) (`src/adapters/opencode.ts`)
  - [pi](architecture/agent-protocols/pi.md) (`src/adapters/pi.ts`)
