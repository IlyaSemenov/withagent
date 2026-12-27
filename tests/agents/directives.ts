// Prompts that tell a fake model or a fake agent what to do, so that the same test runs with both.

/** Creates prompts that a fake model or a fake agent obeys. */
export const directives = {
  /** Answers `answer #N <text>`, where N counts the prompts of the conversation. */
  say: (text: string) => `DO:SAY ${text}`,
  /** Answers `<model> <effort>` with those that the agent asked for. */
  settings: "DO:SETTINGS",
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

/** Finds the last directive of a text. */
export function findDirective(text: string): Directive | undefined {
  const match = [...text.matchAll(/DO:([A-Z_]+)(?: ([^\n]*))?/g)].at(-1)
  return match && { name: match[1] as string, argument: match[2] ?? "" }
}
