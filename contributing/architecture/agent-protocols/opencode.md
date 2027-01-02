# OpenCode protocol

The adapter runs `opencode serve` on a random port of the loopback interface with a random password, and talks to it over HTTP.
The statements below were checked with OpenCode 1.19.6.

- An interrupted or failed turn reports `session.idle` twice, and the second report can come after the start of the next turn.
  The adapter ignores it until the user message of its own prompt appears.
- A turn interrupted while OpenCode retries a request ends without an error, like a completed one; only the missing `finish` of its last message tells that the model has not answered.
- OpenCode can update the messages of previous turns at any time, so the adapter accepts only the answers to the user messages of the current turn.
- An approval request is gone with status 404 when its turn has been interrupted; any other failure to answer it stops the agent.
- A turn that fails before it starts, such as for an unknown model, may never report idle, so the adapter ends it shortly after the error.
- A rejected approval ends the turn unless the rejection has a message.
- A session works in its own directory whatever directory the server runs in, so the adapter refuses to resume it in another one.
- OpenCode installs a package into its configuration directory on the first start.
  Stopped meanwhile, it leaves a lock that delays the next start by up to a minute.
  During the installation, the process can take gigabytes of memory, so a test or an experiment with a configuration directory of its own must make the directory read-only and must not leave the process running.

In an isolated session, the adapter replaces the configuration through the environment, and the credentials stay in the data directory, which it does not change.
No option turns off only the instructions and the MCP servers, so `src/adapters/opencode-config.ts` reads the configuration of the user and passes on the settings of the model and the providers:

- `XDG_CONFIG_HOME` points to a temporary directory.
  Its subdirectory `opencode` must exist, or OpenCode fails, and must be read-only, or OpenCode installs its package there.
- OpenCode also reads `~/.opencode`, whatever the configuration directory is; `OPENCODE_TEST_HOME` moves it.
  Changing `HOME` instead would hide the credentials of cloud providers.
- The model and the variant of the default agent win over the model of the top level, so the adapter copies them to the agent of the session.
  The user can also define an agent in a Markdown file in `agent/`, `agents/`, `mode/`, or `modes/` of a configuration directory, of which the last two win.
  The adapter finds `name`, `model`, and `variant` in its front matter only when each is on a line of its own, such as `model: own/a`, not in other forms of YAML.
- A reference such as `{file:./key}` depends on the place of the configuration, so the adapter makes it absolute; OpenCode itself resolves it and `{env:…}`.
- `opencode debug config` prints the resolved configuration, but hides the keys.
- The system prompt belongs to an agent, so the adapter defines one in `OPENCODE_CONFIG_CONTENT`.
  The `system` field of a prompt would only add to the prompt of OpenCode.
- `OPENCODE_DB=:memory:` keeps the conversation in memory; what OpenCode writes to its log does not contain the prompts.
- Without a title, a new session makes one more request to a model for it.
- Versions before 1.17 may ignore some of the variables, so the adapter checks the version.
  It also checks that the resolved configuration has no MCP servers, instructions, and plugins, which an organization can add.

OpenCode accepts an answer that does not match the schema of its `format` option, so the adapter does not support `outputSchema`; [a backlog item](../../../backlog/structured-output-for-opencode-and-pi.md) tracks it.
