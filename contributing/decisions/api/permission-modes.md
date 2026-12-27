# Permission modes

The agents limit themselves in different ways: Codex has a sandbox and an approval policy, Claude Code has rules for tools and a sandbox for Bash only, OpenCode has rules for tools, and pi has nothing.
`permissions` is one of three modes, `native`, `read-only`, and `full`, each of which gives the same guarantee for every agent that supports it.
What a mode does besides can differ: in `full`, pi also trusts the settings and extensions of the project, because it has no approvals to skip.
An agent that cannot enforce a mode rejects it instead of coming close.

The alternatives:

- Separate settings, such as `filesystem: "read-only"`, `network: false`, and `approval: "never"`, would express more, such as a review without network access.
  But most combinations have no equivalent in most agents, so callers would have to learn which of them work for each agent, and the most dangerous mistake, a limit that is not enforced, would be the easiest one.
- A read-only mode by instructions in the prompt or by removing the tools that write would cover OpenCode and pi.
  But a shell command can still write, so the name would promise more than the mode does.

Revisit the choice when a use needs a limit that no mode has and at least two agents can enforce.
