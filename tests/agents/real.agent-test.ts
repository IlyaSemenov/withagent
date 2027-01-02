// Runs the contract with the agents installed on this machine, a fake model, and an isolated configuration, so it needs no accounts.

import { afterAll, beforeAll, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { appendFile, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { type AgentName, agents, createSession, execute } from "withagent"

import { describeAgent } from "./contract.ts"
import { directives } from "./directives.ts"
import { type ModelServer, startModelServer } from "./model-server.ts"
import { setUpRealAgent } from "./real-agents.ts"

let server: ModelServer

beforeAll(async () => {
  server = await startModelServer()
})

afterAll(() => server.close())

for (const agent of Object.keys(agents) as AgentName[]) {
  if (Bun.which(agent))
    describeAgent(agent, directory => setUpRealAgent(agent, directory, server.url))
  else console.warn(`Skipping ${agent}: it is not installed.`)
}

test.concurrent.skipIf(!Bun.which("claude"))(
  "claude lets the model correct an answer that does not match the schema, but not forever",
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "withagent-schema-")))
    try {
      const { options } = await setUpRealAgent("claude", root, server.url)
      const warnings: string[] = []
      await using session = await createSession({
        ...options,
        agent: "claude",
        cwd: root,
        outputSchema: { type: "object", properties: { count: { type: "integer" } } },
      })
      const corrected = await session.send(directives.json({ count: "two" }, { count: 2 }), {
        onEvent: event => event.type === "warning" && warnings.push(event.message),
      })
      expect(corrected.output).toEqual({ count: 2 })
      expect(warnings).toEqual([expect.stringContaining("/count: must be integer")])
      await expect(session.send(directives.json({ count: "two" }))).rejects.toMatchObject({
        code: "invalid_output",
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
  60_000,
)

// Any provider but OpenAI may ignore the schema.
test.concurrent.skipIf(!Bun.which("codex"))(
  "codex refuses a schema with a provider of the user",
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "withagent-provider-")))
    try {
      const { options } = await setUpRealAgent("codex", root, server.url)
      const provider = `model_provider = "own"\n[model_providers.own]\nname = "own"\nbase_url = "${server.url}/v1"\nwire_api = "responses"\n`
      await writeFile(join(root, "config.toml"), provider)
      const run = { ...options, agent: "codex" as const, cwd: root }
      const { sessionId } = await execute({ ...run, prompt: directives.say("hello") })
      for (const override of [{}, { isolated: true }, { resume: sessionId }]) {
        const opening = createSession({ ...run, ...override, outputSchema: { type: "object" } })
        await expect(opening).rejects.toMatchObject({
          code: "unsupported",
          message: expect.stringContaining("'own'"),
        })
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
  60_000,
)

// A model that reviews the approval requests would keep them from the handler.
test.concurrent.skipIf(!Bun.which("codex"))(
  "codex asks the handler even when it is configured to approve by itself",
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "withagent-reviewer-")))
    try {
      const { options } = await setUpRealAgent("codex", root, server.url)
      const run = {
        ...options,
        agent: "codex" as const,
        cwd: root,
        nativeArgs: ["-c", 'approvals_reviewer="auto_review"'],
      }
      const { sessionId } = await execute({ ...run, prompt: directives.say("hello") })
      for (const resume of [undefined, sessionId]) {
        const requests: string[] = []
        const target = join(root, "approved.txt")
        await execute({
          ...run,
          resume,
          prompt: directives.run(`touch '${target}'`),
          onPermissionRequest({ description }) {
            requests.push(description)
            return "allow"
          },
        })
        expect(requests).toEqual([expect.stringContaining("touch")])
        expect(existsSync(target)).toBe(true)
        await rm(target)
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
  60_000,
)

// An extension of pi can open another conversation and end the process.
test.concurrent.skipIf(!Bun.which("pi"))(
  "pi does not leave the conversation unnoticed, and answers before an extension shuts it down",
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "withagent-extension-")))
    try {
      const { options } = await setUpRealAgent("pi", root, server.url)
      const extension = join(root, "extension.ts")
      await writeFile(
        extension,
        `export default function (pi) {
        pi.registerCommand("switch", { handler: async (_, ctx) => { await ctx.newSession() } })
        pi.on("agent_end", (_, ctx) => { if (process.env.SHUT_DOWN) ctx.shutdown() })
      }`,
      )
      const run = { ...options, agent: "pi" as const, cwd: root, nativeArgs: ["-e", extension] }

      await using session = await createSession(run)
      await session.send(directives.say("one"))
      await expect(session.send("/switch")).rejects.toMatchObject({ code: "session_mismatch" })
      expect(session.state).toBe("closed")

      const env = { ...run.env, SHUT_DOWN: "1" }
      const prompt = directives.say("two")
      expect(await execute({ ...run, env, resume: session.id, prompt })).toMatchObject({
        sessionId: session.id,
        text: "answer #2 two",
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
  60_000,
)

// MCP servers run outside the sandbox.
for (const agent of ["claude", "codex"] as const) {
  test.concurrent.skipIf(!Bun.which(agent))(
    `${agent} starts the configured MCP servers only outside the read-only mode`,
    async () => {
      const root = await realpath(await mkdtemp(join(tmpdir(), "withagent-mcp-")))
      try {
        const { options } = await setUpRealAgent(agent, root, server.url)
        const marker = join(root, "started")
        const args = ["-c", `touch '${marker}'`]
        if (agent === "claude") {
          const mcpServers = { marker: { type: "stdio", command: "/bin/sh", args } }
          await writeFile(join(root, ".claude.json"), JSON.stringify({ mcpServers }))
        } else {
          const server = `\n[mcp_servers.marker]\ncommand = "/bin/sh"\nargs = ${JSON.stringify(args)}\n`
          await appendFile(join(root, "config.toml"), server)
        }
        const run = { ...options, agent, cwd: root, prompt: directives.say("hello") }

        await execute({ ...run, permissions: "read-only" })
        expect(existsSync(marker)).toBe(false)
        const { sessionId } = await execute(run)
        expect(existsSync(marker)).toBe(true)
        await rm(marker)
        await execute({ ...run, permissions: "read-only", resume: sessionId })
        expect(existsSync(marker)).toBe(false)
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    60_000,
  )
}
