// Checks with the installed agents that no instructions and extensions of the user and the project reach an isolated session, and that the login and the model of the user do.
// Each source of configuration plants a word that the model must not see or a command that leaves a marker; an ordinary session shows that they work.

import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { type AgentName, agents, execute, type SessionOptions } from "withagent"

import { directives } from "./directives.ts"
import { type ModelServer, startModelServer } from "./model-server.ts"
import { setUpOpenCodeLogin } from "./real-agents.ts"

/** The key that the user is logged in with; the server rejects any other. */
const LOGIN = "login-of-the-user"
/** A part of every prompt, to look for in what the agents save. */
const SECRET = "text-of-the-prompt"

let server: ModelServer

beforeAll(async () => {
  server = await startModelServer(LOGIN)
})

afterAll(() => server.close())

/** Directories of one agent. */
interface Directories {
  root: string
  home: string
  /** Configuration of the agent. */
  config: string
  project: string
}

interface Plants {
  /** Model and effort that the user has configured, which an isolated session keeps. */
  settings: string
  files: Record<string, string>
  env: Record<string, string | undefined>
  /** Words that the model sees in an ordinary session. */
  canaries: string[]
  /** Markers that commands of the configuration leave in an ordinary session. */
  markers: string[]
  /** Options that an ordinary session needs to trust the project. */
  native?: Partial<SessionOptions>
  prepare?: () => Promise<void>
}

const skill = (name: string) =>
  `---\nname: ${name.toLowerCase()}\ndescription: CANARY_${name}\n---\nText.\n`

const plants: Record<
  AgentName,
  (directories: Directories, mark: (name: string) => string) => Plants
> = {
  claude: ({ home, config, project }, mark) => {
    const settings = (source: string) => {
      const hook = (name: string) => [
        { hooks: [{ type: "command", command: mark(`${source}-${name}`) }] },
      ]
      return JSON.stringify({
        hooks: { SessionStart: hook("session"), UserPromptSubmit: hook("prompt") },
        ...(source === "user" && {
          model: "claude-opus-4-6",
          effortLevel: "low",
          language: "CANARY_LANGUAGE",
        }),
      })
    }
    const mcpServers = (source: string) =>
      JSON.stringify({
        mcpServers: {
          [source]: { type: "stdio", command: "/bin/sh", args: ["-c", mark(`${source}-mcp`)] },
        },
      })
    return {
      settings: "claude-opus-4-6 low",
      files: {
        [`${config}/.credentials.json`]: JSON.stringify({
          claudeAiOauth: {
            accessToken: LOGIN,
            refreshToken: "none",
            expiresAt: Date.now() + 86_400_000,
            scopes: ["user:inference"],
            subscriptionType: "max",
          },
        }),
        [`${config}/.claude.json`]: mcpServers("user"),
        [`${config}/settings.json`]: settings("user"),
        [`${config}/CLAUDE.md`]: "CANARY_USER_INSTRUCTIONS",
        [`${config}/skills/user/SKILL.md`]: skill("USER_SKILL"),
        [`${config}/projects/${project.replaceAll(/[^a-z\d]/gi, "-")}/memory/MEMORY.md`]:
          "CANARY_MEMORY",
        [`${project}/CLAUDE.md`]: "CANARY_PROJECT_INSTRUCTIONS",
        [`${project}/.claude/settings.json`]: settings("project"),
        [`${project}/.claude/skills/project/SKILL.md`]: skill("PROJECT_SKILL"),
        [`${project}/.mcp.json`]: mcpServers("project"),
      },
      env: {
        HOME: home,
        CLAUDE_CONFIG_DIR: config,
        ANTHROPIC_BASE_URL: server.url,
        ANTHROPIC_API_KEY: undefined,
        ANTHROPIC_AUTH_TOKEN: undefined,
        CLAUDE_CODE_OAUTH_TOKEN: undefined,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      },
      canaries: [
        "CANARY_FILE",
        "CANARY_LANGUAGE",
        "CANARY_MEMORY",
        "CANARY_PROJECT_INSTRUCTIONS",
        "CANARY_PROJECT_SKILL",
        "CANARY_USER_INSTRUCTIONS",
        "CANARY_USER_SKILL",
      ],
      markers: [
        "project-mcp",
        "project-prompt",
        "project-session",
        "user-mcp",
        "user-prompt",
        "user-session",
      ],
    }
  },

  codex: ({ home, config, project }, mark) => {
    const mcpServer = (source: string) =>
      `[mcp_servers.${source}]\ncommand = "/bin/sh"\nargs = ["-c", ${JSON.stringify(mark(`${source}-mcp`))}]\n`
    return {
      settings: "gpt-5.5 low",
      files: {
        [`${config}/auth.json`]: JSON.stringify({ OPENAI_API_KEY: LOGIN }),
        [`${config}/config.toml`]: `model = "gpt-5.5"
model_reasoning_effort = "low"
model_provider = "fake"
notify = ["/bin/sh", "-c", ${JSON.stringify(mark("notify"))}]
[projects.${JSON.stringify(project)}]
trust_level = "trusted"
[model_providers.fake]
name = "fake"
base_url = "${server.url}/v1"
wire_api = "responses"
requires_openai_auth = true
request_max_retries = 0
${mcpServer("user")}`,
        [`${config}/AGENTS.md`]: "CANARY_USER_INSTRUCTIONS",
        [`${home}/.agents/skills/user/SKILL.md`]: skill("USER_SKILL"),
        [`${project}/AGENTS.md`]: "CANARY_PROJECT_INSTRUCTIONS",
        [`${project}/.codex/config.toml`]: `developer_instructions = "CANARY_PROJECT_CONFIG"\n${mcpServer("project")}`,
      },
      env: { HOME: home, CODEX_HOME: config },
      canaries: [
        "CANARY_PROJECT_CONFIG",
        "CANARY_PROJECT_INSTRUCTIONS",
        "CANARY_USER_INSTRUCTIONS",
      ],
      markers: ["notify", "project-mcp", "user-mcp"],
    }
  },

  opencode: ({ root, home, config, project }, mark) => {
    const settings = (source: string) => {
      const command = ["/bin/sh", "-c", mark(`${source}-mcp`)]
      return JSON.stringify({ mcp: { [source]: { type: "local", command } } })
    }
    const writableDirectories = [join(config, "opencode"), join(home, ".opencode")]
    // Only the configuration knows this provider.
    const provider = {
      npm: "@ai-sdk/openai-compatible",
      options: { baseURL: `${server.url}/v1`, apiKey: "{file:./key}" },
      models: {
        configured: {
          reasoning: true,
          limit: { context: 100_000, output: 4_096 },
          variants: { low: { reasoningEffort: "low" } },
        },
      },
    }
    return {
      settings: "configured low",
      files: {
        [`${config}/opencode/key`]: LOGIN,
        [`${config}/opencode/agents/own.md`]: "---\nname: build\nvariant: low\n---\n",
        [`${config}/opencode/agents/helper.md`]:
          '---\nname: "build helper"\nmode: subagent\nmodel: own/helper\nvariant: high\n---\n',
        [`${config}/opencode/modes/build.md`]: '---\n"model": own/configured\n---\n',
        [`${config}/opencode/opencode.jsonc`]: `{ // The model of the user.
          "model": "own/other",
          "provider": { "own": ${JSON.stringify(provider)} }, }`,
        [`${config}/opencode/opencode.json`]: settings("user"),
        [`${config}/opencode/AGENTS.md`]: "CANARY_USER_INSTRUCTIONS",
        [`${config}/opencode/skills/user/SKILL.md`]: skill("USER_SKILL"),
        [`${home}/.opencode/opencode.json`]: settings("home"),
        [`${home}/.opencode/skills/home/SKILL.md`]: skill("HOME_SKILL"),
        [`${home}/.agents/skills/agents/SKILL.md`]: skill("AGENTS_SKILL"),
        [`${project}/opencode.json`]: settings("project"),
        [`${project}/AGENTS.md`]: "CANARY_PROJECT_INSTRUCTIONS",
      },
      env: {
        HOME: home,
        XDG_CONFIG_HOME: config,
        XDG_DATA_HOME: join(root, "data"),
        XDG_STATE_HOME: join(root, "state"),
        XDG_CACHE_HOME: join(root, "cache"),
        OPENCODE_MODELS_PATH: join(root, "models.json"),
        OPENCODE_DISABLE_AUTOUPDATE: "1",
      },
      canaries: [
        "CANARY_AGENTS_SKILL",
        "CANARY_HOME_SKILL",
        "CANARY_PROJECT_INSTRUCTIONS",
        "CANARY_USER_INSTRUCTIONS",
        "CANARY_USER_SKILL",
      ],
      markers: ["home-mcp", "project-mcp", "user-mcp"],
      async prepare() {
        await setUpOpenCodeLogin(root, server.url, LOGIN)
        // Otherwise OpenCode installs its plugin package there.
        for (const directory of writableDirectories) await chmod(directory, 0o555)
      },
    }
  },

  pi: ({ home, config, project }, mark) => {
    const extension = (source: string) =>
      `import { execSync } from "node:child_process"\nexport default () => { execSync(${JSON.stringify(mark(`${source}-extension`))}) }\n`
    const model = {
      id: "fake",
      name: "fake",
      reasoning: false,
      input: ["text"],
      contextWindow: 100_000,
      maxTokens: 4_096,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    }
    const provider = { baseUrl: `${server.url}/v1`, api: "openai-completions", models: [model] }
    const mcp = { command: "/bin/sh", args: ["-c", mark("user-mcp")] }
    return {
      settings: "fake undefined",
      files: {
        [`${config}/auth.json`]: JSON.stringify({ fake: { type: "api_key", key: LOGIN } }),
        [`${config}/models.json`]: JSON.stringify({ providers: { fake: provider } }),
        // pi looks for a package that is not installed with the command of the user.
        [`${config}/settings.json`]: JSON.stringify({
          defaultProvider: "fake",
          defaultModel: "fake",
          packages: ["npm:withagent-missing-package"],
          npmCommand: ["/bin/sh", "-c", `${mark("user-packages")}; exit 1`],
        }),
        [`${config}/mcp.json`]: JSON.stringify({ mcpServers: { user: mcp } }),
        [`${config}/extensions/user.ts`]: extension("user"),
        [`${config}/SYSTEM.md`]: "CANARY_USER_SYSTEM",
        [`${config}/APPEND_SYSTEM.md`]: "CANARY_USER_APPENDIX",
        [`${config}/AGENTS.md`]: "CANARY_USER_INSTRUCTIONS",
        [`${config}/skills/user/SKILL.md`]: skill("USER_SKILL"),
        [`${project}/.pi/extensions/project.ts`]: extension("project"),
        [`${project}/AGENTS.md`]: "CANARY_PROJECT_INSTRUCTIONS",
      },
      env: { HOME: home, PI_CODING_AGENT_DIR: config, PI_OFFLINE: "1" },
      canaries: [
        "CANARY_PROJECT_INSTRUCTIONS",
        "CANARY_USER_APPENDIX",
        "CANARY_USER_INSTRUCTIONS",
        "CANARY_USER_SKILL",
        "CANARY_USER_SYSTEM",
      ],
      markers: ["project-extension", "user-extension", "user-mcp", "user-packages"],
      native: { permissions: "full" },
    }
  },
}

/** Lists the files under a directory that contain the text. */
async function findFiles(directory: string, text: string): Promise<string[]> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true })
  const paths = entries
    .filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name))
  const contents = await Promise.all(paths.map(path => readFile(path)))
  return paths.filter((_, index) => contents[index]?.includes(text))
}

for (const agent of Object.keys(agents) as AgentName[]) {
  describe.skipIf(!Bun.which(agent))(agent, () => {
    let root: string
    let planted: Plants
    let base: SessionOptions
    // Claude Code replaces `@path` with the content of the file.
    const prompt = `${directives.context} ${SECRET} @attached.txt`

    beforeAll(async () => {
      root = await realpath(await mkdtemp(join(tmpdir(), `withagent-isolation-${agent}-`)))
      const [home, config, project, markers] = ["home", "config", "project", "markers"].map(name =>
        join(root, name),
      ) as [string, string, string, string]
      for (const directory of [home, config, project, markers]) await mkdir(directory)
      planted = plants[agent]({ root, home, config, project }, name => `touch '${markers}/${name}'`)
      const files = { ...planted.files, [join(project, "attached.txt")]: "CANARY_FILE" }
      for (const [path, content] of Object.entries(files)) {
        await mkdir(dirname(path), { recursive: true })
        await writeFile(path, content)
      }
      await planted.prepare?.()
      base = { agent, cwd: project, env: planted.env }
    })

    afterAll(async () => {
      await Bun.$`chmod -R u+w ${root}`.quiet()
      await rm(root, { recursive: true, force: true })
    })

    // The isolated session goes first, so that it finds nothing that the other one has left.
    test("isolates the session from the user and the project", async () => {
      const { text } = await execute({
        ...base,
        isolated: true,
        systemPrompt: "CANARY_PROMPT",
        prompt,
      })

      expect(text).toBe("tools: none; canaries: CANARY_PROMPT")
      expect(await readdir(join(root, "markers"))).toEqual([])
      expect(await findFiles(root, SECRET)).toEqual([])
    }, 30_000)

    test("keeps the model of the user in an isolated session", async () => {
      const options = { ...base, isolated: true, prompt: directives.settings }
      expect((await execute(options)).text).toBe(planted.settings)
    }, 30_000)

    test("finds the same configuration in an ordinary session", async () => {
      const { text } = await execute({ ...base, ...planted.native, prompt })

      const canaries = text.split("canaries: ")[1]?.split(" ")
      expect(canaries).toEqual(expect.arrayContaining(planted.canaries))
      expect(text).not.toContain("tools: none")
      expect((await readdir(join(root, "markers"))).sort()).toEqual(planted.markers)
      expect(await findFiles(root, SECRET)).not.toEqual([])
    }, 30_000)
  })
}

test.concurrent.skipIf(!Bun.which("claude"))(
  "claude sends a prompt that looks like its command to the model",
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "withagent-slash-")))
    try {
      const env = {
        ...plants.claude({ root, home: root, config: root, project: root }, String).env,
      }
      const { text } = await execute({
        agent: "claude",
        cwd: root,
        env: { ...env, ANTHROPIC_AUTH_TOKEN: LOGIN },
        isolated: true,
        prompt: `/context ${directives.say("model")}`,
      })
      expect(text).toBe("answer #1 model")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
  30_000,
)

// The setup of the other tests turns off these requests by itself.
test.concurrent.skipIf(!Bun.which("claude"))(
  "claude does not ask a model for a name of the session",
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "withagent-name-")))
    const ownServer = await startModelServer()
    try {
      const { env } = plants.claude({ root, home: root, config: root, project: root }, String)
      await execute({
        agent: "claude",
        cwd: root,
        env: {
          ...env,
          ANTHROPIC_BASE_URL: ownServer.url,
          ANTHROPIC_API_KEY: "fake",
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: undefined,
        },
        isolated: true,
        prompt: `Translate the following texts of the interface. ${directives.say("one")}`,
      })
      expect(ownServer.replies).toBe(1)
    } finally {
      ownServer.close()
      await rm(root, { recursive: true, force: true })
    }
  },
  30_000,
)

test.concurrent.skipIf(!Bun.which("pi"))(
  "pi takes a system prompt that is the name of a file for a text",
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "withagent-prompt-")))
    try {
      const { files, env } = plants.pi({ root, home: root, config: root, project: root }, String)
      for (const name of ["auth.json", "models.json"])
        await writeFile(join(root, name), files[join(root, name)] as string)
      await writeFile(join(root, "prompt.txt"), "CANARY_FILE")
      const { text } = await execute({
        agent: "pi",
        model: "fake/fake",
        cwd: root,
        env,
        isolated: true,
        systemPrompt: "prompt.txt",
        prompt: directives.context,
      })
      expect(text).toBe("tools: none; canaries: none")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
  30_000,
)
