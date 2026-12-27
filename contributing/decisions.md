# Decisions

## API

- [One options object](decisions/api/one-options-object.md): `createSession({ agent, resume })` rather than `resumeSession` or typed options of each agent.
- [Permission modes](decisions/api/permission-modes.md): three named modes rather than separate settings of the file system, the network, and approvals.
- [Progress through a callback](decisions/api/progress-through-a-callback.md): `onEvent` and a promise of the result rather than an async iterable.

## Agents

- [Protocols of the agents](decisions/agents/agent-protocols.md): the machine protocol of each installed command rather than its one-shot mode, an SDK, or the Agent Client Protocol.

## Testing

- [Package tests on the sources](decisions/testing/package-tests-on-sources.md): the tests resolve the package name to `src/`, and a package test of its own checks the packed package as a consumer installs it, rather than running every test on the built package.
