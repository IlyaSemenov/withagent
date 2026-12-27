# Review without network access

The read-only mode leaves the network open, so an agent that reads a malicious file can send data out.

Find out:

- Whether Claude Code can block the network of Bash without an approval prompt, and Codex with `networkAccess: false`, while both still reach their model.
- What to do with the built-in web tools, which run outside the sandbox.
- Whether it should be a mode or an option; [a decision](../contributing/decisions/api/permission-modes.md) explains why there are no separate settings.
