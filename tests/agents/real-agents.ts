// Installed agents that use a fake model and a configuration of their own, so they need no accounts.

import { chmod, mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { type AgentName, createSession } from "withagent"

import type { AgentSetup } from "./contract.ts"

const MISSING_UUID = "00000000-0000-4000-8000-000000000000"

const setups: Record<
  AgentName,
  (directory: string, serverUrl: string) => Promise<Omit<AgentSetup, "stallTimeoutMs" | "effort">>
> = {
  claude: async (directory, serverUrl) => ({
    otherModel: "claude-opus-4-6",
    missingSession: MISSING_UUID,
    options: {
      env: {
        CLAUDE_CONFIG_DIR: directory,
        ANTHROPIC_BASE_URL: serverUrl,
        ANTHROPIC_API_KEY: "fake",
        ANTHROPIC_AUTH_TOKEN: undefined,
        CLAUDE_CODE_OAUTH_TOKEN: undefined,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      },
    },
  }),

  codex: async (directory, serverUrl) => {
    // The adapter accepts a schema only with the built-in provider.
    const config = `model = "gpt-5.5"\nopenai_base_url = "${serverUrl}/v1"\napproval_policy = "on-request"\nsandbox_mode = "read-only"\n`
    await writeFile(join(directory, "config.toml"), config)
    await writeFile(join(directory, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "fake" }))
    return {
      otherModel: "gpt-5.4",
      missingSession: MISSING_UUID,
      options: { env: { CODEX_HOME: directory } },
    }
  },

  opencode: async (directory, serverUrl) => {
    const model = { tool_call: true, limit: { context: 100_000, output: 4_096 } }
    const provider = {
      npm: "@ai-sdk/openai-compatible",
      options: { baseURL: `${serverUrl}/v1`, apiKey: "fake" },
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
        OPENCODE_MODELS_PATH: join(directory, "models.json"),
        OPENCODE_DISABLE_AUTOUPDATE: "1",
      },
    }
    await setUpOpenCodeLogin(directory, serverUrl)
    // OpenCode installs its plugin package into a writable configuration directory; stopped meanwhile, it leaves a lock that delays the next start.
    await mkdir(join(directory, "config", "opencode"), { recursive: true, mode: 0o755 })
    await chmod(join(directory, "config", "opencode"), 0o555)
    // Instances of OpenCode that start together with an empty state fail to create its database.
    await using _session = await createSession({ ...options, agent: "opencode", cwd: directory })
    return { otherModel: "fake/other", missingSession: "ses_missing000000000000", options }
  },

  pi: async (directory, serverUrl) => {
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
      baseUrl: `${serverUrl}/v1`,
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

/**
 * Prepares an installed agent to run with the fake model and a configuration of its own in the directory.
 * Hides the skills and other user files that agents read from the home directory besides their own configuration.
 */
export async function setUpRealAgent(
  agent: AgentName,
  directory: string,
  serverUrl: string,
): Promise<AgentSetup> {
  const home = join(directory, "home")
  await mkdir(home)
  const setup = await setups[agent](directory, serverUrl)
  return {
    ...setup,
    effort: "low",
    stallTimeoutMs: 4_000,
    options: { ...setup.options, env: { ...setup.options.env, HOME: home } },
  }
}

/** Adds the provider of the fake model to the catalog of OpenCode, and the credentials for it, so that it needs no definition in the configuration. */
export async function setUpOpenCodeLogin(
  directory: string,
  serverUrl: string,
  key = "fake",
): Promise<void> {
  const model = {
    release_date: "2026-01-01",
    attachment: false,
    reasoning: false,
    temperature: true,
    tool_call: true,
    limit: { context: 100_000, output: 4_096 },
  }
  const provider = {
    id: "fake",
    name: "Fake",
    env: [],
    npm: "@ai-sdk/openai-compatible",
    api: `${serverUrl}/v1`,
    models: { fake: { id: "fake", name: "fake", ...model } },
  }
  await writeFile(join(directory, "models.json"), JSON.stringify({ fake: provider }))
  await mkdir(join(directory, "data", "opencode"), { recursive: true })
  await writeFile(
    join(directory, "data", "opencode", "auth.json"),
    JSON.stringify({ fake: { type: "api", key } }),
  )
}
