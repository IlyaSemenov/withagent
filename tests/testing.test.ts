// Simulated agents for applications in processes of their own.

import { describe, expect, test } from "bun:test"
import { type ChildProcessByStdio, spawn } from "node:child_process"
import { once } from "node:events"
import { join } from "node:path"
import type { Readable } from "node:stream"
import { text } from "node:stream/consumers"

import { AgentError } from "withagent"
import { serveTestAgents, type TestAgentServer } from "withagent/testing"

const cliPath = join(import.meta.dirname, "../src/cli.ts")
const indexPath = join(import.meta.dirname, "../src/index.ts")
const never = () => new Promise<never>(() => {})

type Application = ChildProcessByStdio<null, Readable, null>

/** Starts Node.js with the test agents; without them, `PATH` leads to no agents either. */
function start(args: string[], agents: TestAgentServer): Application {
  const node = Bun.which("node") as string
  return spawn(node, args, {
    env: { PATH: "/missing", ...agents.env },
    stdio: ["ignore", "pipe", "inherit"],
  })
}

async function finish(application: Application) {
  const exited = once(application, "exit")
  const output = await text(application.stdout)
  return { output, exitCode: (await exited)[0] as number | null }
}

/** Runs a script with the API of the package, and returns the value of its `result`. */
async function runScript(body: string, agents: TestAgentServer): Promise<unknown> {
  const code = `import { createSession, execute } from ${JSON.stringify(indexPath)}
    const catchError = ({ name, message, code, partialText, stderr, exitCode }) => ({ name, message, code, partialText, stderr, exitCode })
    let result
    ${body}
    console.log(JSON.stringify(result))`
  const { output } = await finish(start(["--input-type=module", "-e", code], agents))
  return JSON.parse(output)
}

test("answers the command and records its session", async () => {
  await using agents = await serveTestAgents({ respond: ({ prompt }) => `Answer to ${prompt}` })
  const application = start([cliPath, "claude", "--model", "sonnet", "Review"], agents)
  expect(await finish(application)).toEqual({ output: "Answer to Review\n", exitCode: 0 })
  expect(agents.sessions).toHaveLength(1)
  expect(agents.sessions[0]).toMatchObject({
    agent: "claude",
    options: { model: "sonnet" },
    prompts: ["Review"],
    state: "closed",
  })
})

test("passes events, approvals, and results between the processes", async () => {
  await using agents = await serveTestAgents({
    async respond({ turn }, { emit, requestPermission }) {
      emit({ type: "reasoning", text: "Ж" })
      const decision = await requestPermission({ tool: "Bash", description: "npm test" })
      return {
        text: JSON.stringify({ turn, decision }),
        usage: { inputTokens: 2, outputTokens: 1 },
        raw: { cost: 3 },
      }
    },
  })
  const script = `
    const events = []
    await using session = await createSession({
      agent: "codex",
      outputSchema: { type: "object" },
      onPermissionRequest: ({ description }) => description === "npm test" ? "allow" : "deny",
    })
    await session.send("Review")
    const { output, usage, raw } = await session.send("Again", { onEvent: event => void events.push(event.text) })
    result = { output, usage, raw, events }`
  expect(await runScript(script, agents)).toEqual({
    output: { turn: 2, decision: "allow" },
    usage: { inputTokens: 2, outputTokens: 1 },
    raw: { cost: 3 },
    events: [null, "Ж", '{"turn":2,"decision":"allow"}'],
  })
})

test("passes the failures of the opening and of a turn", async () => {
  await using agents = await serveTestAgents({
    onOpen({ resume }) {
      if (resume) throw new AgentError("session_not_found", "No such conversation")
    },
    respond({ prompt }) {
      if (prompt === "Crash") throw new AgentError("agent_failed", "Crashed", { exitCode: 3 })
      throw new AgentError("agent_failed", "Overloaded", { stderr: "HTTP 529", partialText: "Let" })
    },
  })
  const script = `
    const missing = await createSession({ agent: "codex", resume: "old" }).catch(catchError)
    await using session = await createSession({ agent: "codex" })
    const overloaded = await session.send("Review").catch(catchError)
    const state = session.state
    const crashed = await session.send("Crash").catch(catchError)
    result = { missing, overloaded, state, crashed, lastState: session.state }`
  expect(await runScript(script, agents)).toMatchObject({
    missing: { name: "AgentError", code: "session_not_found", message: "No such conversation" },
    overloaded: { code: "agent_failed", stderr: "HTTP 529", partialText: "Let" },
    state: "idle",
    crashed: { message: "Crashed", exitCode: 3 },
    lastState: "closed",
  })
})

test("lets a turn time out, and the session goes on", async () => {
  await using agents = await serveTestAgents({
    respond: ({ turn }) => (turn === 1 ? never() : "Done"),
  })
  const script = `
    await using session = await createSession({ agent: "pi" })
    const { code } = await session.send("Review", { timeoutMs: 50 }).catch(catchError)
    const { text } = await session.send("Again")
    result = { code, text }`
  expect(await runScript(script, agents)).toEqual({ code: "timeout", text: "Done" })
})

test("records the options that the application has passed", async () => {
  await using agents = await serveTestAgents({
    respond: ({ options }) => String(Object.hasOwn(options.env ?? {}, "API_KEY")),
  })
  const script = `
    const signal = new AbortController().signal
    const env = { MODE: "test", API_KEY: undefined }
    result = (await execute({ agent: "pi", prompt: "Review", env, signal })).text`
  expect(await runScript(script, agents)).toBe("true")
  expect(agents.sessions[0]?.options).toStrictEqual({
    agent: "pi",
    env: { MODE: "test", API_KEY: undefined },
  })
})

describe("the record is complete", () => {
  /** Starts a command whose agent does not answer, and waits for its prompt. */
  async function startEndlessCommand() {
    const started = Promise.withResolvers<AbortSignal>()
    const agents = await serveTestAgents({
      respond(_, turn) {
        started.resolve(turn.signal)
        return never()
      },
    })
    const application = start([cliPath, "codex", "Review"], agents)
    const finished = finish(application)
    const signal = await started.promise
    expect(agents.sessions[0]?.state).toBe("busy")
    return { agents, application, finished, signal }
  }

  test("once an interrupted application has exited", async () => {
    const { agents, application, finished, signal } = await startEndlessCommand()
    application.kill("SIGINT")
    await finished
    expect(agents.sessions[0]?.state).toBe("closed")
    expect(signal.aborted).toBe(true)
    await agents.close()
  })

  test("once the agents of a killed application are closed", async () => {
    const { agents, application, finished, signal } = await startEndlessCommand()
    application.kill("SIGKILL")
    await finished
    await agents.close()
    expect(agents.sessions[0]?.state).toBe("closed")
    expect(signal.aborted).toBe(true)
  })

  test("once the agents of a running application are closed", async () => {
    const { agents, finished, signal } = await startEndlessCommand()
    await Promise.all([agents.close(), agents.close()])
    expect(agents.sessions[0]?.state).toBe("closed")
    expect(signal.aborted).toBe(true)
    expect((await finished).exitCode).toBe(1)
  })
})

test("serializes the answer once and ignores extra fields", async () => {
  let count = 0
  const answer = { text: "Done", raw: { toJSON: () => ++count }, id: 1n }
  await using agents = await serveTestAgents({ respond: () => answer })
  const script = `result = (await execute({ agent: "pi", prompt: "Review" })).raw`
  expect(await runScript(script, agents)).toBe(1)
  expect(count).toBe(1)
})

test("closes the session after an answer that cannot reach the application", async () => {
  await using agents = await serveTestAgents({ respond: () => ({ text: "Done", raw: 1n }) })
  const script = `
    await using session = await createSession({ agent: "pi" })
    const { code, message } = await session.send("Review").catch(catchError)
    result = { code, message, state: session.state }`
  expect(await runScript(script, agents)).toEqual({
    code: "protocol_error",
    message: expect.stringContaining("BigInt"),
    state: "closed",
  })
  expect(agents.sessions[0]?.state).toBe("closed")
})

test("treats an error while serializing the answer as an error of `respond`", async () => {
  const toJSON = () => {
    throw new AgentError("agent_failed", "Overloaded")
  }
  await using agents = await serveTestAgents({ respond: () => ({ text: "", raw: { toJSON } }) })
  const script = `
    await using session = await createSession({ agent: "pi" })
    const { code, message } = await session.send("Review", { timeoutMs: 2_000 }).catch(catchError)
    result = { code, message, state: session.state }`
  expect(await runScript(script, agents)).toEqual({
    code: "agent_failed",
    message: "Overloaded",
    state: "idle",
  })
})

test("fails instead of starting a real agent after the test has closed the agents", async () => {
  const agents = await serveTestAgents({ respond: () => agents.close().then(never) })
  const script = `
    const options = { agent: "claude", prompt: "Review" }
    const { code: duringTurn } = await execute(options).catch(catchError)
    const { code, message } = await execute(options).catch(catchError)
    result = { duringTurn, code, message }`
  expect(await runScript(script, agents)).toEqual({
    duringTurn: "agent_failed",
    code: "agent_failed",
    message: expect.stringContaining("Cannot reach the test agents"),
  })
})

test.each(["", "agents"])(
  "fails instead of starting a real agent when the variable is '%s'",
  async value => {
    await using agents = await serveTestAgents()
    const env = Object.fromEntries(Object.keys(agents.env).map(name => [name, value]))
    const script = `
    const options = { agent: "claude", prompt: "Review", executable: "/missing" }
    result = (await execute(options).catch(catchError)).message`
    expect(await runScript(script, { ...agents, env })).toStartWith("Cannot reach the test agents")
  },
)
