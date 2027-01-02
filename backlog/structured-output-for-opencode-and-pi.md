# Structured output for OpenCode and pi

OpenCode and pi reject `outputSchema`, because neither enforces a schema; [a decision](../contributing/decisions/api/structured-output.md) explains why withagent does not validate answers itself.

What is known:

- OpenCode 1.18.34 takes a schema in the `format` field of a prompt and gives the model the tool `StructuredOutput`, but accepts an answer that violates the schema.
- pi 1.11.0 has no such option, but an extension passed with `-e` could register a tool whose parameters are the schema; whether pi validates them is not checked.
  In an isolated session, the extension must load despite `--no-extensions`, and its tool must stay available despite `--no-tools`.

Open questions:

- Whether to validate the answers in withagent, which would enable both agents at once, and with what validator, given that the package has no runtime dependencies.
- Whether a wrong answer should fail the turn or go back to the model, as in Claude Code.
