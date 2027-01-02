# Test agents of another process

`createTestAgents` replaces `execute` inside one process.
A test of a command or of a development server starts the application in a process of its own, where it cannot pass a function:

```ts
await using agents = await serveTestAgents({ respond: () => "Done" })
await run("review", { env: { ...process.env, ...agents.env } })
```

`serveTestAgents` listens on a local port, and the variable in `env` makes `createSession` and `execute` connect to it instead of starting an agent.
The session logic runs in the application, and `respond` runs in the test, where it can use the variables and the assertions of the test.

The alternatives:

- Fake commands `claude`, `codex`, `opencode`, and `pi` in `PATH` would need nothing in the production code and would also exercise the start and the end of a process.
  But each must speak the protocol of its agent, which the package would have to publish and keep in step with the adapters, and an agent that the test has not replaced would start for real.
- Commands that speak one protocol of the package, passed as `executable`, would avoid the four protocols.
  But the application would have to let the test set this option.
- Leaving it to the applications would keep the package smaller.
  But their fakes would depend on the internal protocol between the package and the agent, and break with its changes.

The cost is that the production code reads a variable made for tests.
It gives no new power to whoever controls the environment, since `PATH` already decides which agent starts.
While the variable is set, even to a wrong value, a failure to connect fails the call, so a test never spends the limits of the developer.
