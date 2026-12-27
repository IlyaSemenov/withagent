# Windows

`src/process/` depends on process groups, `ps`, and `/bin/sh`.

To support Windows:

- Stop the process tree with `taskkill /T`, or keep the agent in a job object, which also covers the death of the host.
- Start the commands that npm installs as `.cmd` files, which `spawn` does not run directly.
- Add Windows to the test workflow; the fake agents of `tests/fake-agent/install.ts` are shell scripts.
