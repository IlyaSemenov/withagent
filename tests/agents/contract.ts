// The behavior that every agent must show through the package; runs with fake agents and with the real ones.

import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  type AgentEvent,
  type AgentName,
  agents,
  createSession,
  execute,
  type SessionOptions,
} from "withagent"

import { directives } from "./directives.ts"

/** Time allowed to prepare an agent for the contract tests. */
const SETUP_TIMEOUT_MS = 60_000

/** What the contract needs to run one agent. */
export interface AgentSetup {
  /** Options that make the agent run with a fake model. */
  options: Omit<SessionOptions, "agent" | "cwd">
  /** A model other than the one of `options`, and an effort that it supports. */
  otherModel: string
  effort: string
  /** ID in the form that the agent uses, but of no conversation. */
  missingSession: string
  /** Enough for the agent to start answering after its first turn. */
  stallTimeoutMs: number
}

const TEST_TIMEOUT_MS = 30_000

const outputSchema = {
  // Libraries that generate schemas add the dialect.
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  properties: { count: { type: "integer" } },
  required: ["count"],
  additionalProperties: false,
}

/** Declares the tests of one agent; `setUp` gets an empty directory for the state of the agent. */
export function describeAgent(
  agent: AgentName,
  setUp: (stateDirectory: string) => Promise<AgentSetup>,
): void {
  describe(agent, () => {
    let root: string
    let setup: AgentSetup
    let base: SessionOptions

    beforeAll(async () => {
      root = await realpath(await mkdtemp(join(tmpdir(), `withagent-${agent}-`)))
      await Promise.all(["state", "project", "other-project"].map(name => mkdir(join(root, name))))
      setup = await setUp(join(root, "state"))
      base = { ...setup.options, agent, cwd: join(root, "project") }
    }, SETUP_TIMEOUT_MS)

    afterAll(() => rm(root, { recursive: true, force: true }))

    function it(name: string, run: () => Promise<void>): void {
      test.concurrent(name, run, TEST_TIMEOUT_MS)
    }

    /** Path in the working directory that a test writes to. */
    function getTarget(name: string): string {
      return join(root, "project", name)
    }

    it("answers a prompt", async () => {
      const result = await execute({ ...base, prompt: directives.say("hello") })

      expect(result).toMatchObject({
        agent,
        text: "answer #1 hello",
        usage: { inputTokens: 10, outputTokens: 7 },
      })
      expect(result.sessionId).toMatch(/\w{8}/)
    })

    it("uses the given model and effort", async () => {
      const { otherModel: model, effort } = setup
      const { text } = await execute({ ...base, model, effort, prompt: directives.settings })

      // The provider gets the model without its own name.
      expect(text).toBe(`${model.split("/").at(-1)} ${effort}`)
    })

    it("reports the progress of a turn and keeps it out of the answer", async () => {
      const events: AgentEvent[] = []
      const result = await execute({
        ...base,
        permissions: "full",
        prompt: directives.run("echo tool-output"),
        onEvent: event => events.push(event),
      })

      expect(result.text).toStartWith("tool said: ")
      expect(result.text).toContain("tool-output")
      expect(result.text).not.toContain("let me run it")
      // Two requests to the model.
      expect(result.usage).toEqual({ inputTokens: 20, outputTokens: 14 })

      expect(events[0]).toEqual({ type: "session", sessionId: result.sessionId })
      const types = events
        .map(({ type }) => type)
        .filter((type, index, all) => type !== all[index - 1])
      expect(types).toEqual(["session", "text", "tool_start", "tool_end", "text"])
      const start = events.find(event => event.type === "tool_start")
      const end = events.find(event => event.type === "tool_end")
      expect(JSON.stringify(start?.input)).toContain("echo tool-output")
      expect(JSON.stringify(end?.output)).toContain("tool-output")
      expect(end).toMatchObject({ callId: start?.callId, name: start?.name, isError: false })

      const texts = Map.groupBy(
        events.filter(event => event.type === "text"),
        ({ messageId }) => messageId,
      )
      expect([...texts.values()].map(deltas => deltas.map(({ text }) => text).join(""))).toEqual([
        "let me run it",
        result.text,
      ])
    })

    if (agents[agent].outputSchema) {
      it("returns the parsed answer for a schema", async () => {
        const events: AgentEvent[] = []
        const result = await execute({
          ...base,
          outputSchema,
          prompt: directives.json({ count: 2 }),
          onEvent: event => events.push(event),
        })

        expect(result.output).toEqual({ count: 2 })
        expect(JSON.parse(result.text)).toEqual({ count: 2 })
        // The means by which the agent gets the answer stay out of the progress.
        expect(new Set(events.map(({ type }) => type))).toEqual(new Set(["session", "text"]))
      })

      it("passes the whole schema to the model", async () => {
        const { $schema: _, ...schema } = {
          ...outputSchema,
          properties: { schema: { type: "object" } },
          required: ["schema"],
        }
        const { output } = await execute({
          ...base,
          outputSchema: schema,
          prompt: directives.schema,
        })
        expect(output).toEqual({ schema })
      })

      it("fails when the answer is not for the schema, and stays usable", async () => {
        await using session = await createSession({ ...base, outputSchema })
        await expect(session.send(directives.say("plain"))).rejects.toMatchObject({
          code: "invalid_output",
          partialText: expect.stringContaining("plain"),
        })
        expect((await session.send(directives.json({ count: 3 }))).output).toEqual({ count: 3 })
      })
    } else {
      it("refuses a schema, which it cannot enforce", async () => {
        await expect(createSession({ ...base, outputSchema })).rejects.toMatchObject({
          code: "unsupported",
        })
      })
    }

    it("continues the conversation in a session", async () => {
      await using session = await createSession(base)
      const result1 = await session.send(directives.say("one"))
      const result2 = await session.send(directives.say("two"))

      expect([result1.text, result2.text]).toEqual(["answer #1 one", "answer #2 two"])
      expect([result1.sessionId, result2.sessionId]).toEqual([session.id, session.id])
      expect(result2.usage).toEqual({ inputTokens: 10, outputTokens: 7 })
    })

    it("resumes the conversation in a new process", async () => {
      const { sessionId } = await execute({ ...base, prompt: directives.say("one") })
      const result = await execute({ ...base, resume: sessionId, prompt: directives.say("two") })

      expect(result).toMatchObject({
        sessionId,
        text: "answer #2 two",
        usage: { inputTokens: 10, outputTokens: 7 },
      })
    })

    it("fails to open a session when the conversation to resume is missing", async () => {
      const opening = createSession({ ...base, resume: setup.missingSession })

      await expect(opening).rejects.toMatchObject({
        code: "session_not_found",
        agent,
        sessionId: setup.missingSession,
      })
    })

    it("resumes the conversation in another directory or fails", async () => {
      const { sessionId } = await execute({ ...base, prompt: directives.say("one") })
      const resumed = execute({
        ...base,
        cwd: join(root, "other-project"),
        resume: sessionId,
        prompt: directives.say("two"),
      })

      if (agent === "claude" || agent === "codex")
        expect(await resumed).toMatchObject({ sessionId, text: "answer #2 two" })
      else await expect(resumed).rejects.toMatchObject({ code: "session_not_found" })
    })

    it("stays usable after a timeout and a cancellation", async () => {
      await using session = await createSession(base)
      // The first turn of an agent can be slow to start, and the next one must start before its timeout.
      await session.send(directives.say("before"))
      await expect(
        session.send(directives.stall, { timeoutMs: setup.stallTimeoutMs }),
      ).rejects.toMatchObject({
        code: "timeout",
        sessionId: session.id,
        partialText: "answer #",
      })
      expect(session.state).toBe("idle")

      const controller = new AbortController()
      const turn = session.send(directives.stall, {
        signal: controller.signal,
        onEvent: ({ type }) => type === "text" && controller.abort("enough"),
      })
      await expect(turn).rejects.toMatchObject({ code: "cancelled", cause: "enough" })

      // The late events of the cancelled turn must not complete this one.
      expect((await session.send(directives.say("after"))).text).toBe("answer #4 after")
    })

    it("does not take an interrupted retry for an answer", async () => {
      const controller = new AbortController()
      const turn = execute({
        ...base,
        prompt: directives.failRequests,
        signal: controller.signal,
        // The first warning tells about the retry.
        onEvent: ({ type }) => type === "warning" && controller.abort("retry"),
      })
      await expect(turn).rejects.toMatchObject({ code: "cancelled", cause: "retry" })
    })

    if (agent !== "claude") {
      // Claude Code retries for minutes before it reports wrong credentials.
      it("tells wrong credentials from other failures", async () => {
        await expect(execute({ ...base, prompt: directives.failAuth })).rejects.toMatchObject({
          code: "auth_required",
          agent,
        })
      })
    }

    it("runs a command without asking in the full mode", async () => {
      const target = getTarget("full.txt")
      await execute({ ...base, permissions: "full", prompt: directives.run(`touch '${target}'`) })

      expect(existsSync(target)).toBe(true)
    })

    if (agents[agent].permissionRequests) {
      it("denies what the agent asks about when there is no handler", async () => {
        const target = getTarget("denied.txt")
        const events: AgentEvent[] = []
        const result = await execute({
          ...base,
          prompt: directives.run(`touch '${target}'`),
          onEvent: event => events.push(event),
        })

        expect(existsSync(target)).toBe(false)
        expect(events.filter(({ type }) => type === "warning")).toEqual([
          expect.objectContaining({ message: expect.stringMatching(/^Denied .*touch/) }),
        ])
        // The agent learns about the denial and answers.
        expect(result.text).toStartWith("tool said: ")
      })

      it("lets the handler approve an action", async () => {
        const target = getTarget("approved.txt")
        await execute({
          ...base,
          prompt: directives.run(`touch '${target}'`),
          onPermissionRequest: request =>
            request.agent === agent && request.description.includes("touch") ? "allow" : "deny",
        })

        expect(existsSync(target)).toBe(true)
      })
    }

    if (agents[agent].permissions.includes("read-only")) {
      it("cannot write to the working directory in the read-only mode", async () => {
        const target = getTarget("read-only.txt")
        // The answer shows that the command has run.
        const prompt = directives.run(`touch '${target}'; echo $((1234 * 5678))`)
        const options = {
          ...base,
          permissions: "read-only" as const,
          onPermissionRequest: () => "allow" as const,
        }

        // The conversation has run with full access before, which must not carry over.
        const { sessionId } = await execute({
          ...base,
          permissions: "full",
          prompt: directives.say("one"),
        })
        for (const resume of [undefined, sessionId]) {
          const result = await execute({ ...options, resume, prompt })
          expect(result.text).toContain("7006652")
          expect(existsSync(target)).toBe(false)
        }
      })

      it("does not carry full access over to a resumed conversation", async () => {
        const target = getTarget("carried.txt")
        const { sessionId } = await execute({
          ...base,
          permissions: "full",
          prompt: directives.say("one"),
        })
        await execute({ ...base, resume: sessionId, prompt: directives.run(`touch '${target}'`) })

        expect(existsSync(target)).toBe(false)
      })
    } else {
      it("refuses the read-only mode, which it cannot enforce", async () => {
        await expect(createSession({ ...base, permissions: "read-only" })).rejects.toMatchObject({
          code: "unsupported",
        })
      })
    }

    describe("isolated", () => {
      it("gives the model only the system prompt", async () => {
        const isolated = { ...base, isolated: true, prompt: directives.context }
        const { text } = await execute({ ...isolated, systemPrompt: "Translate. CANARY_PROMPT" })
        expect(text).toBe("tools: none; canaries: CANARY_PROMPT")
        expect((await execute(isolated)).text).toBe("tools: none; canaries: none")
      })

      it("replaces the instructions of the agent", async () => {
        const ordinary = { ...base, prompt: directives.instructions }
        const { text: ordinaryText } = await execute(ordinary)
        const isolated = { ...ordinary, isolated: true }
        for (const systemPrompt of ["Translate the texts.", undefined]) {
          const { text } = await execute({ ...isolated, systemPrompt })
          expect(text).toContain(systemPrompt ?? "")
          // The agents still tell the model facts such as the working directory.
          expect(text.length).toBeLessThan(ordinaryText.length / 2)
        }
      })

      it("runs no command", async () => {
        const target = getTarget("isolated.txt")
        const prompt = directives.run(`touch '${target}'`)
        await execute({ ...base, isolated: true, prompt })

        expect(existsSync(target)).toBe(false)
      })

      it("keeps the conversation only until the session is closed", async () => {
        const session = await createSession({ ...base, isolated: true })
        try {
          await session.send(directives.say("one"))
          expect((await session.send(directives.say("two"))).text).toBe("answer #2 two")
        } finally {
          await session.close()
        }
        await expect(createSession({ ...base, resume: session.id })).rejects.toMatchObject({
          code: "session_not_found",
        })
      })

      if (agents[agent].outputSchema) {
        it("returns the parsed answer for a schema", async () => {
          const { output } = await execute({
            ...base,
            isolated: true,
            systemPrompt: "Count.",
            outputSchema,
            prompt: directives.json({ count: 2 }),
          })
          expect(output).toEqual({ count: 2 })
        })
      }
    })
  })
}
