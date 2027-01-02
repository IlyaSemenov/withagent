# One options object

A caller picks the agent at run time, such as from a command-line argument, and mostly uses what the agents have in common.
So `createSession` and `execute` take one object whose `agent` is a value like any other:

```ts
await createSession({ agent, cwd, resume: sessionId, permissions: "read-only" })
```

What an agent does not support fails at run time with `unsupported`, and the `agents` object tells in advance what the agent never supports; its version or its configuration can limit it further.
Everything specific to one agent goes through `nativeArgs` and `env`.

The alternatives:

- `resumeSession(agent, sessionId, options)` next to `createSession` makes resuming visible in the name.
  But a caller that sometimes resumes would need a branch between two calls with the same options, and `execute` would need a pair too.
- Options typed by the agent, such as a union with `permissions: "native" | "full"` for pi, would move the errors to compile time.
  But a call with an agent of the type `AgentName` would not compile without narrowing, and that is the main use.
- Typed options for the features of each agent, such as `claude: { settings }`, would be easier to discover than `nativeArgs`.
  But they would repeat the command lines of four agents, which change with every version.
