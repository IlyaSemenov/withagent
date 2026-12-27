// Runs the contract with the agents installed on this machine, a fake model, and an isolated configuration, so it needs no accounts.

import { afterAll, beforeAll, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { appendFile, chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { type AgentName, agents, createSession, execute } from "withagent"

import { type AgentSetup, describeAgent } from "./contract.ts"
import { directives } from "./directives.ts"
import { type ModelServer, startModelServer } from "./model-server.ts"

let server: ModelServer

beforeAll(async () => {
  server = await startModelServer()
})

afterAll(() => server.close())

const MISSING_UUID = "00000000-0000-4000-8000-000000000000"

const setups: Record<
  AgentName,
  (directory: string) => Promise<Omit<AgentSetup, "stallTimeoutMs" | "effort">>
> = {
  claude: async directory => ({
    otherModel: "claude-opus-4-6",
    missingSession: MISSING_UUID,
    options: {
      env: {
        CLAUDE_CONFIG_DIR: directory,
        ANTHROPIC_BASE_URL: server.url,
        ANTHROPIC_API_KEY: "fake",
        ANTHROPIC_AUTH_TOKEN: undefined,
        CLAUDE_CODE_OAUTH_TOKEN: undefined,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      },
    },
  }),

  codex: async directory => {
    const provider = `name = "fake"\nbase_url = "${server.url}/v1"\nenv_key = "FAKE_KEY"\nwire_api = "responses"\nrequest_max_retries = 0\nstream_max_retries = 1\n`
    const config = `model = "gpt-5.5"\nmodel_provider = "fake"\napproval_policy = "on-request"\nsandbox_mode = "read-only"\n`
    await writeFile(
      join(directory, "config.toml"),
      `${config}\n[model_providers.fake]\n${provider}`,
    )
    return {
      otherModel: "gpt-5.4",
      missingSession: MISSING_UUID,
      options: { env: { CODEX_HOME: directory, FAKE_KEY: "fake" } },
    }
  },

  opencode: async directory => {
    const model = { tool_call: true, limit: { context: 100_000, output: 4_096 } }
    const provider = {
      npm: "@ai-sdk/openai-compatible",
      options: { baseURL: `${server.url}/v1`, apiKey: "fake" },
      models: {
        fake: model,
        other: { ...model, reasoning: true, variants: { low: { reasoningEffort: "low" } } },
      },
    }
    const config = {
      small_model: "fake/fake",
      permission: { bash: "ask" },
      provider: { fake: provider },
    }
    const options = {
      model: "fake/fake",
      env: {
        XDG_CONFIG_HOME: join(directory, "config"),
        XDG_DATA_HOME: join(directory, "data"),
        XDG_STATE_HOME: join(directory, "state"),
        XDG_CACHE_HOME: join(directory, "cache"),
        OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
        OPENCODE_DISABLE_MODELS_FETCH: "1",
        OPENCODE_DISABLE_AUTOUPDATE: "1",
      },
    }
    // OpenCode installs its plugin package into a writable configuration directory; stopped meanwhile, it leaves a lock that delays the next start.
    await mkdir(join(directory, "config", "opencode"), { recursive: true, mode: 0o755 })
    await chmod(join(directory, "config", "opencode"), 0o555)
    // Instances of OpenCode that start together with an empty state fail to create its database.
    await using _session = await createSession({ ...options, agent: "opencode", cwd: directory })
    return { otherModel: "fake/other", missingSession: "ses_missing000000000000", options }
  },

  pi: async directory => {
    const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
    const model = {
      id: "fake",
      name: "fake",
      reasoning: false,
      input: ["text"],
      contextWindow: 100_000,
      maxTokens: 4_096,
      cost,
    }
    const models = [model, { ...model, id: "other", reasoning: true }]
    const provider = {
      baseUrl: `${server.url}/v1`,
      api: "openai-completions",
      apiKey: "fake",
      models,
    }
    await writeFile(
      join(directory, "models.json"),
      JSON.stringify({ providers: { fake: provider } }),
    )
    return {
      otherModel: "fake/other",
      missingSession: MISSING_UUID,
      options: { model: "fake/fake", env: { PI_CODING_AGENT_DIR: directory, PI_OFFLINE: "1" } },
    }
  },
}

/** Hides the skills and other user files that agents read from the home directory besides their own configuration. */
async function setUpIsolated(agent: AgentName, directory: string): Promise<AgentSetup> {
  const home = join(directory, "home")
  await mkdir(home)
  const setup = await setups[agent](directory)
  return {
    ...setup,
    effort: "low",
    stallTimeoutMs: 4_000,
    options: { ...setup.options, env: { ...setup.options.env, HOME: home } },
  }
}

for (const agent of Object.keys(agents) as AgentName[]) {
  if (Bun.which(agent)) describeAgent(agent, directory => setUpIsolated(agent, directory))
  else console.warn(`Skipping ${agent}: it is not installed.`)
}

// A model that reviews the approval requests would keep them from the handler.
test.concurrent.skipIf(!Bun.which("codex"))(
  "codex asks the handler even when it is configured to approve by itself",
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "withagent-reviewer-")))
    try {
      const { options } = await setUpIsolated("codex", root)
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
      const { options } = await setUpIsolated("pi", root)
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
        const { options } = await setUpIsolated(agent, root)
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
