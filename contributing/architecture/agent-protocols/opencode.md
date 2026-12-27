# OpenCode protocol

The adapter runs `opencode serve` on a random port of the loopback interface with a random password, and talks to it over HTTP.
The statements below were checked with OpenCode 1.18.34.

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
