# Read-only mode for OpenCode and pi

OpenCode and pi reject `permissions: "read-only"`, because neither has a sandbox, and rules for tools do not stop a shell command from writing.

The idea is to start the whole agent in a sandbox of the operating system, Seatbelt on macOS and bubblewrap on Linux, that denies writes to `cwd`.

Open questions:

- Which directories each agent must write to, such as its database and its cache, and what happens when one of them is inside `cwd`.
- Whether the sandbox should come from a dependency, and what to do when the system does not have one.
- Whether the same sandbox should replace those of Claude Code and Codex, so that the mode means exactly the same everywhere.
