# Isolated sessions

Some programs use an agent as a language model: they send data with instructions, often unattended, and need only the answer.
The agent must then not act, follow the instructions or load the extensions that the user has for coding, or fill the history of conversations.
`isolated` turns all of this off at once, and `systemPrompt` gives the instructions:

```ts
await execute({ agent, isolated: true, systemPrompt: "Translate the texts.", prompt })
```

The guarantee is the same for every agent, and an agent that cannot give it fails with `unsupported`.
Options that an isolated session would have to ignore, such as `permissions`, are rejected rather than accepted without effect.

Everything else stays as in an ordinary session: the login, the model, the reasoning effort, and the model providers of the user.

The alternatives:

- Separate settings, such as `tools: false`, `configuration: false`, and `history: false`, would allow other combinations, such as a coding session that is not saved.
  But the agents do not turn these off independently: Codex has one option for an isolated thread, and the safe mode of Claude Code covers several sources at once.
  Callers would have to learn which combinations work for each agent, and a forgotten setting would leave a leak.
- Ignoring the whole configuration except for the login would make the result depend less on the user, and OpenCode and pi would need no settings copied.
  But the model of an ordinary session and of an isolated one would differ without a visible reason, every program would have to ask for a model that the user has already chosen, and a login that is a part of the configuration, such as `apiKeyHelper` of Claude Code or a provider of OpenCode, would not work.
- A fourth value of `permissions`, such as `none`, would need no new option.
  But the permissions tell what the agent may do, and they can change when a conversation is resumed, while the isolation also covers what the model is told and what is saved.
- `systemPrompt` in any session would let callers replace the instructions of a coding agent.
  But in OpenCode, the prompt belongs to an agent definition, so replacing it would drop the one that the user has configured with its permissions, and Claude Code keeps the prompt with which a conversation has started when it is resumed.
  Callers can put instructions for a coding session into the prompt.
- Leaving it to `nativeArgs` and `env` would need no API.
  But each agent needs a different set, parts of which are easy to miss, such as the automatic memory of Claude Code or `~/.opencode`, and older versions ignore some of them silently.

Revisit the separate settings when a use needs one of them alone and at least two agents can enforce it.
