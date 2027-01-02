import { describe, expect, test } from "bun:test"
import { setTimeout as delay } from "node:timers/promises"

import { AgentError } from "./error.ts"
import type { createSession as createRealSession, execute as executeForReal } from "./session.ts"
import { createTestAgents, type TestPrompt, type TestTurn } from "./testing.ts"
import type { AgentEvent } from "./types.ts"

const never = () => new Promise<never>(() => {})

/** Plays an agent that completes its answer when it is being stopped. */
const answerOnAbort = (_: TestPrompt, { signal }: TestTurn) =>
  new Promise<string>(resolve => {
    signal.addEventListener("abort", () => resolve("Just finished"))
  })

test("answers the prompts of a session and records it", async () => {
  const agents = createTestAgents({
    respond: ({ agent, prompt, turn }) => `${agent} ${turn}: ${prompt}`,
  })
  // The application accepts the real function.
  const createSession: typeof createRealSession = agents.createSession

  const session = await createSession({ agent: "claude", permissions: "read-only" })
  const result1 = await session.send("Review")
  const result2 = await session.send("Fix")

  expect([result1.text, result2.text]).toEqual(["claude 1: Review", "claude 2: Fix"])
  expect(result1).toMatchObject({ agent: "claude", sessionId: session.id })
  expect(agents.sessions).toHaveLength(1)
  expect(agents.sessions[0]).toMatchObject({
    agent: "claude",
    id: session.id,
    options: { permissions: "read-only" },
    prompts: ["Review", "Fix"],
    state: "idle",
  })

  await session.close()
  expect(agents.sessions[0]?.state).toBe("closed")
})

test("runs a single prompt", async () => {
  const agents = createTestAgents({ respond: () => "Done" })
  const execute: typeof executeForReal = agents.execute

  expect(await execute({ agent: "pi", prompt: "Review" })).toMatchObject({ text: "Done" })
  expect(agents.sessions[0]).toMatchObject({ prompts: ["Review"], state: "closed" })
})

test("answers with nothing by default", async () => {
  const { text } = await createTestAgents().execute({ agent: "codex", prompt: "Review" })
  expect(text).toBe("")
})

test("parses the answer for a schema", async () => {
  const agents = createTestAgents({
    respond: ({ turn }) => (turn === 1 ? '{"count":2}' : "Two"),
  })
  const session = await agents.createSession({ agent: "codex", outputSchema: { type: "object" } })
  expect(await session.send("Count")).toMatchObject({ text: '{"count":2}', output: { count: 2 } })
  await expect(session.send("Count")).rejects.toMatchObject({ code: "invalid_output" })
  expect(session.state).toBe("idle")
})

test("gives each new conversation an ID of its own and keeps that of a resumed one", async () => {
  const agents = createTestAgents()
  const { sessionId } = await agents.execute({ agent: "codex", prompt: "Review" })
  await agents.execute({ agent: "codex", prompt: "Review" })
  await agents.execute({ agent: "codex", prompt: "Fix", resume: sessionId })
  const ids = agents.sessions.map(({ id }) => id)
  agents.reset()
  const { id } = await agents.createSession({ agent: "codex" })

  expect(ids).toEqual([sessionId, expect.any(String), sessionId])
  expect(new Set([...ids, id]).size).toBe(3)
})

test("accepts a directory that does not exist", async () => {
  const agents = createTestAgents()
  await agents.execute({ agent: "codex", cwd: "/missing/repo", prompt: "Review" })
  expect(agents.sessions[0]?.options.cwd).toBe("/missing/repo")
})

test("rejects options that the agent does not support, without opening a session", async () => {
  const agents = createTestAgents()
  for (const options of [{ permissions: "read-only" }, { outputSchema: {} }] as const) {
    const opening = agents.createSession({ agent: "pi", ...options })
    await expect(opening).rejects.toMatchObject({ code: "unsupported" })
  }
  expect(agents.sessions).toEqual([])
})

test("reads the options of the application once and records what it passed", async () => {
  const agents = createTestAgents()
  const createOptions = () => {
    const names = ["codex", "pi"] as const
    let reads = 0
    return {
      prompt: "Review",
      get agent() {
        return names[reads++] ?? "claude"
      },
    }
  }
  expect((await agents.createSession(createOptions())).agent).toBe("codex")
  expect((await agents.execute(createOptions())).agent).toBe("codex")
  expect(agents.sessions.map(({ options }) => options.agent)).toEqual(["codex", "codex"])

  const options = { agent: "codex" as const, model: "model-1" }
  const opening = agents.createSession(options)
  options.model = "model-2"
  await opening
  expect(agents.sessions[2]?.options.model).toBe("model-1")

  const timeouts = { timeoutMs: 1_000, startupTimeoutMs: 2_000 }
  await agents.execute({ agent: "codex", prompt: "Review", ...timeouts })
  expect(agents.sessions[3]?.options.startupTimeoutMs).toBe(2_000)
})

test("records the state of the session", async () => {
  const agents = createTestAgents()
  const session = await agents.createSession({ agent: "codex" })
  const states: unknown[] = []
  const record = () => states.push([session.state, agents.sessions[0]?.state])

  record()
  await session.send("Review", { onEvent: record })
  record()
  await session.close()
  record()
  expect(states).toEqual([
    ["idle", "idle"],
    ["busy", "busy"],
    ["idle", "idle"],
    ["closed", "closed"],
  ])
})

test("forgets the sessions on reset", async () => {
  const agents = createTestAgents()
  await agents.execute({ agent: "codex", prompt: "Review" })
  agents.reset()
  expect(agents.sessions).toEqual([])
})

describe("a turn", () => {
  test("reports the answer as an event", async () => {
    const events: AgentEvent[] = []
    await createTestAgents({ respond: () => "Done" }).execute({
      agent: "codex",
      prompt: "Review",
      onEvent: event => void events.push(event),
    })
    expect(events).toEqual([
      { type: "session", sessionId: expect.any(String) },
      { type: "text", messageId: "answer", text: "Done" },
    ])
  })

  test("does not repeat the text that the test has emitted", async () => {
    const events: AgentEvent[] = []
    await createTestAgents({
      respond(_, { emit }) {
        emit({ type: "tool_start", callId: "1", name: "Bash", input: "ls" })
        emit({ type: "text", messageId: "1", text: "Do" })
        emit({ type: "text", messageId: "1", text: "ne" })
        return "Done"
      },
    }).execute({ agent: "codex", prompt: "Review", onEvent: event => void events.push(event) })
    expect(events.map(({ type }) => type)).toEqual(["session", "tool_start", "text", "text"])
  })

  test("returns the usage and the native record", async () => {
    const answer = { text: "Done", usage: { inputTokens: 2, outputTokens: 1 }, raw: { cost: 3 } }
    const result = await createTestAgents({ respond: () => answer }).execute({
      agent: "codex",
      prompt: "Review",
    })
    expect(result).toMatchObject(answer)
  })

  test("asks the application for approval", async () => {
    const agents = createTestAgents({
      respond: (_, { requestPermission }) =>
        requestPermission({ tool: "Bash", description: "npm test" }),
    })
    const options = { agent: "claude", prompt: "Test" } as const

    const handled = await agents.execute({
      ...options,
      onPermissionRequest: ({ description }) => (description === "npm test" ? "allow" : "deny"),
    })
    expect(handled.text).toBe("allow")
    expect((await agents.execute(options)).text).toBe("deny")
    expect((await agents.execute({ ...options, permissions: "full" })).text).toBe("allow")
  })
})

describe("a failure", () => {
  test("of a turn has the details of the session, which stays open", async () => {
    const agents = createTestAgents({
      respond({ turn }, { emit }) {
        if (turn > 1) return "Done"
        emit({ type: "text", messageId: "1", text: "Let me see" })
        throw new AgentError("agent_failed", "Overloaded", { stderr: "HTTP 529" })
      },
    })
    const session = await agents.createSession({ agent: "codex" })

    const error = await session.send("Review").catch((error: unknown) => error)
    expect(error).toBeInstanceOf(AgentError)
    expect(error).toMatchObject({
      code: "agent_failed",
      message: "Overloaded",
      agent: "codex",
      sessionId: session.id,
      partialText: "Let me see",
      stderr: "HTTP 529",
    })
    expect((await session.send("Again")).text).toBe("Done")
  })

  test("can bring its partial text, unless the test has already reported it", async () => {
    for (const isReported of [false, true]) {
      const agents = createTestAgents({
        respond(_, { emit }) {
          if (isReported) emit({ type: "text", messageId: "1", text: "Let me see" })
          throw new AgentError("agent_failed", "Overloaded", { partialText: "Let me see" })
        },
      })
      const turn = agents.execute({ agent: "codex", prompt: "Review" })
      await expect(turn).rejects.toMatchObject({ partialText: "Let me see" })
    }
  })

  test("closes the session when a real agent would be gone", async () => {
    const errors = [
      new AgentError("agent_failed", "Crashed", { exitCode: 1 }),
      new AgentError("agent_failed", "Crashed", { signal: "SIGKILL" }),
      new AgentError("session_closed", "Closed"),
      new AgentError("session_mismatch", "Switched"),
      new AgentError("protocol_error", "Unknown message"),
    ]
    for (const error of errors) {
      const agents = createTestAgents({
        respond() {
          throw error
        },
      })
      const session = await agents.createSession({ agent: "codex" })
      const { code, exitCode, signal } = error
      await expect(session.send("Review")).rejects.toMatchObject({ code, exitCode, signal })
      expect(session.state).toBe("closed")
      await expect(session.send("Again")).rejects.toMatchObject({ code: "session_closed" })
      expect(agents.sessions[0]).toMatchObject({ prompts: ["Review"], state: "closed" })
    }
  })

  test("of the opening leaves a closed session in the record", async () => {
    const agents = createTestAgents({
      onOpen({ resume }) {
        if (resume) throw new AgentError("session_not_found", "No such conversation")
      },
    })
    await agents.createSession({ agent: "codex" })
    await expect(agents.createSession({ agent: "codex", resume: "old" })).rejects.toMatchObject({
      code: "session_not_found",
      sessionId: "old",
    })
    expect(agents.sessions[1]).toMatchObject({ prompts: [], state: "closed" })
  })

  test("of the test itself is the cause of `protocol_error` and closes the session", async () => {
    const cause = new Error("Unexpected prompt")
    const agents = createTestAgents({
      respond() {
        throw cause
      },
    })
    const session = await agents.createSession({ agent: "codex" })
    await expect(session.send("Review")).rejects.toMatchObject({ code: "protocol_error", cause })
    expect(session.state).toBe("closed")
  })
})

describe("stopping", () => {
  test("a turn on a timeout keeps the session open", async () => {
    const agents = createTestAgents({ respond: ({ turn }) => (turn === 1 ? never() : "Done") })
    const session = await agents.createSession({ agent: "codex" })
    expect(session.state).toBe("idle")

    const turn = session.send("Review", { timeoutMs: 10 })
    expect(agents.sessions[0]?.state).toBe("busy")
    await expect(turn).rejects.toMatchObject({ code: "timeout" })
    expect(agents.sessions[0]?.state).toBe("idle")
    expect((await session.send("Again")).text).toBe("Done")
  })

  test("a turn on an abort by the application keeps the session open", async () => {
    let turnSignal: AbortSignal | undefined
    const agents = createTestAgents({
      respond(_, { signal, emit }) {
        turnSignal = signal
        emit({ type: "reasoning", text: "Let me see" })
        return never()
      },
    })
    const controller = new AbortController()
    const session = await agents.createSession({ agent: "codex" })
    const turn = session.send("Review", {
      signal: controller.signal,
      onEvent: ({ type }) => type === "reasoning" && controller.abort(),
    })
    await expect(turn).rejects.toMatchObject({ code: "cancelled" })
    expect(turnSignal?.aborted).toBe(true)
    expect(session.state).toBe("idle")
  })

  test("a turn returns an answer from an `abort` listener", async () => {
    const { text } = await createTestAgents({ respond: answerOnAbort }).execute({
      agent: "codex",
      prompt: "Review",
      timeoutMs: 10,
    })
    expect(text).toBe("Just finished")
  })

  test("a turn because of a callback discards an answer from an `abort` listener", async () => {
    const agents = createTestAgents({
      respond(prompt, turn) {
        turn.emit({ type: "reasoning", text: "Let me see" })
        return answerOnAbort(prompt, turn)
      },
    })
    const turn = agents.execute({
      agent: "codex",
      prompt: "Review",
      onEvent({ type }) {
        if (type === "reasoning") throw new Error("Cannot print")
      },
    })
    await expect(turn).rejects.toMatchObject({ code: "cancelled" })
  })

  test("a turn keeps its late events, requests, and errors from the next turn", async () => {
    const late = Promise.withResolvers<void>()
    const requests: string[] = []
    const events: AgentEvent[] = []
    let decision: string | undefined
    const agents = createTestAgents({
      async respond({ turn }, { emit, requestPermission }) {
        if (turn === 2) {
          late.resolve()
          await delay(10)
          return "Done"
        }
        await late.promise
        emit({ type: "reasoning", text: "Late" })
        decision = await requestPermission({ tool: "Bash", description: "late" })
        throw new AgentError("agent_failed", "Crashed", { exitCode: 1, stderr: "Late" })
      },
    })
    const session = await agents.createSession({
      agent: "codex",
      onPermissionRequest({ description }) {
        requests.push(description)
        return "allow"
      },
    })
    await expect(session.send("Review", { timeoutMs: 10 })).rejects.toMatchObject({
      code: "timeout",
    })

    const { text } = await session.send("Again", { onEvent: event => void events.push(event) })
    expect(text).toBe("Done")
    expect(events.map(({ type }) => type)).toEqual(["session", "text"])
    expect(decision).toBe("deny")
    expect(requests).toEqual([])
    expect(session.state).toBe("idle")
  })

  test("a session cancels its turn", async () => {
    let turnSignal: AbortSignal | undefined
    const agents = createTestAgents({
      respond(_, { signal }) {
        turnSignal = signal
        return never()
      },
    })
    const session = await agents.createSession({ agent: "codex" })
    const turn = session.send("Review")
    await Promise.all([
      expect(turn).rejects.toMatchObject({ code: "session_closed" }),
      session.close(),
    ])
    expect(turnSignal?.aborted).toBe(true)
  })

  test("an opening on a timeout leaves a closed session in the record", async () => {
    const agents = createTestAgents({ onOpen: never })
    const opening = agents.createSession({ agent: "codex", startupTimeoutMs: 10 })
    await expect(opening).rejects.toMatchObject({ code: "timeout" })
    expect(agents.sessions[0]?.state).toBe("closed")
  })
})
