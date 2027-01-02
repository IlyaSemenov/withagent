// Prompts that tell a fake model or a fake agent what to do, so that the same test runs with both.

/** Creates prompts that a fake model or a fake agent obeys. */
export const directives = {
  /** Answers `answer #N <text>`, where N counts the prompts of the conversation. */
  say: (text: string) => `DO:SAY ${text}`,
  /** Answers `<model> <effort>` with those that the agent asked for. */
  settings: "DO:SETTINGS",
  /** Answers `tools: <names>; canaries: <words>` with the tools that the model is offered and the words that start with `CANARY_` in its context, or `none`. */
  context: "DO:CONTEXT",
  /** Answers with all that the model is told besides the conversation. */
  instructions: "DO:INSTRUCTIONS",
  /** Answers with this JSON, or with `no schema` when the agent does not ask for JSON; with multiple answers, goes on to the next when the agent rejects an answer. */
  json: (...answers: object[]) =>
    `DO:JSON ${answers.map(answer => JSON.stringify(answer)).join(" THEN ")}`,
  /** Answers with `{"schema":…}`, where the value is the schema that the agent passes to the model. */
  schema: "DO:SCHEMA",
  /** Writes `let me run it`, runs the shell command, and answers with its output. */
  run: (command: string) => `DO:RUN ${command}`,
  /** Writes the start of an answer and goes on for much longer than a test. */
  stall: "DO:STALL",
  /** Fails every request to the model as if its server were down, so that the agent retries. */
  failRequests: "DO:FAIL_REQUESTS",
  /** Fails as if the credentials were wrong. */
  failAuth: "DO:FAIL_AUTH",
}

/** A parsed directive. */
export interface Directive {
  name: string
  argument: string
}

/** Splits the argument of the `JSON` directive into its answers. */
export function splitAnswers(argument: string): string[] {
  return argument.split(" THEN ")
}

/** Finds the last directive of a text. */
export function findDirective(text: string): Directive | undefined {
  const match = [...text.matchAll(/DO:([A-Z_]+)(?: ([^\n]*))?/g)].at(-1)
  return match && { name: match[1] as string, argument: match[2] ?? "" }
}
