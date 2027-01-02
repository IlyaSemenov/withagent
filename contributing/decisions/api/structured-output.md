# Structured output

A program that needs data from an agent passes a JSON Schema and gets the parsed answer:

```ts
const { output } = await execute({ agent: "codex", outputSchema, prompt })
```

`outputSchema` is an option of the session, and the agent enforces it: Claude Code validates the answer and returns the errors to the model, and Codex passes the schema to OpenAI, which constrains the model.
The type of `output` follows from the type of the schema, and is `unknown` where that does not tell the answer.
An agent that has no such means, and Codex with another model provider, which may ignore the schema, fails with `unsupported`.

The alternatives:

- A schema per turn, `session.send(prompt, { outputSchema })`, would let one conversation mix prose and data of several shapes.
  Codex and OpenCode take the schema with the prompt, but Claude Code takes it when the process starts.
  Restarting the process between turns would lose an isolated conversation, which is not saved.
- Validation in withagent, with a repeated prompt after a wrong answer, would work with every agent and model provider and give one guarantee.
  But it needs a validator of JSON Schema, and the package has no runtime dependencies; it would also spend turns of the conversation that the caller has not asked for.
- Asking for JSON in the prompt would also cover OpenCode and pi.
  But the model can ignore it, so the option would promise more than it does.
- A type argument, `execute<Answer>(…)`, would give any schema a type.
  But nothing would tell when it differs from the schema, as with a cast that callers can write themselves.
- A schema of a validation library, such as Zod, would also give `output` a type.
  But it ties the API to an interface of these libraries; callers can generate the JSON Schema from such a schema and parse `output` with it.

Revisit the schema per turn when Claude Code accepts one with the prompt, and the validation when the support of OpenCode, pi, or other providers in Codex is needed.
