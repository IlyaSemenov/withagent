import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { parseAgent, parseConfig, pickModelSettings, readModelSettings } from "./opencode-config.ts"

const parse = (text: string) => parseConfig(text, "/config/opencode.jsonc", { HOME: "/home/me" })

test("reads every configuration of the user, the later ones over the earlier ones", async () => {
  const root = await mkdtemp(join(tmpdir(), "withagent-opencode-config-"))
  try {
    const files = [
      "config/opencode/config.json",
      "config/opencode/opencode.json",
      "config/opencode/opencode.jsonc",
      "own.json",
      ".opencode/opencode.json",
      ".opencode/opencode.jsonc",
      "own/opencode.json",
      "own/opencode.jsonc",
    ]
    for (const [index, file] of files.entries()) {
      await mkdir(dirname(join(root, file)), { recursive: true })
      const provider = { [`p${index}`]: {}, last: { name: file } }
      await writeFile(join(root, file), JSON.stringify({ model: file, provider }))
    }
    const env = {
      HOME: root,
      XDG_CONFIG_HOME: join(root, "config"),
      OPENCODE_CONFIG: "own.json",
      OPENCODE_CONFIG_DIR: "own",
    }

    const { config } = await readModelSettings(root, env)
    expect(config.model).toBe("own/opencode.jsonc")
    expect(config.provider.last).toEqual({ name: "own/opencode.jsonc" })
    expect(Object.keys(config.provider)).toHaveLength(files.length + 1)

    const inline = { ...env, OPENCODE_CONFIG_CONTENT: '{"model":"inline"}' }
    expect((await readModelSettings(root, inline)).config.model).toBe("inline")
    expect(await readModelSettings(root, { HOME: "/missing" })).toEqual({ config: {}, agent: {} })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("reads the agents that are defined in Markdown files", async () => {
  const root = await mkdtemp(join(tmpdir(), "withagent-opencode-config-"))
  const define = async (path: string, frontMatter: string) => {
    await mkdir(dirname(join(root, path)), { recursive: true })
    await writeFile(join(root, path), `---\n${frontMatter}\n---\nBuild.\n`)
  }
  const readAgent = async () => (await readModelSettings(root, { HOME: root })).agent
  try {
    await define(".opencode/agents/build.md", "model: own/agent\nvariant: low")
    expect(await readAgent()).toEqual({ model: "own/agent", variant: "low" })
    await define(".opencode/modes/custom.md", "name: build\nmodel: own/mode")
    expect(await readAgent()).toEqual({ model: "own/mode", variant: "low" })
    await define(".opencode/modes/helper.md", 'name: "build helper"\nmodel: own/helper')
    expect(await readAgent()).toEqual({ model: "own/mode", variant: "low" })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("keeps only the settings of the model", () => {
  const config = { model: "own/a", provider: { own: {} }, mcp: {}, instructions: ["a.md"] }
  expect(pickModelSettings([config])).toEqual({
    config: { model: "own/a", provider: { own: {} } },
    agent: {},
  })
})

test("merges the settings of one provider", () => {
  const options = { apiKey: "1", baseURL: "http://own" }
  const provider1 = { own: { options, models: { a: {} } } }
  const provider2 = { own: { options: { apiKey: "2" } } }
  const { config } = pickModelSettings([{ provider: provider1 }, { provider: provider2 }])
  expect(config.provider).toEqual({
    own: { options: { ...options, apiKey: "2" }, models: { a: {} } },
  })
})

test("finds the model and the variant of the default agent", () => {
  const agent = {
    build: { model: "own/build", variant: "low", prompt: "Build." },
    plan: { model: "own/plan" },
  }
  expect(pickModelSettings([{ agent }]).agent).toEqual({ model: "own/build", variant: "low" })
  expect(pickModelSettings([{ agent }, { default_agent: "plan" }]).agent).toEqual({
    model: "own/plan",
  })
  const mode = { build: { model: "own/mode" } }
  expect(pickModelSettings([{ agent, mode }]).agent).toEqual({ model: "own/mode", variant: "low" })
  const config = parseConfig('{"default_agent":"{env:AGENT}"}', "/config.json", { AGENT: "plan" })
  expect(pickModelSettings([{ agent }, config]).agent).toEqual({ model: "own/plan" })
})

test("reads the front matter of an agent", () => {
  const text = `---\ndescription: "model: no"\n"model": "own/a" # main\nvariant: low\n---\nmodel: own/b\n`
  expect(parseAgent(text)).toEqual({ model: "own/a", variant: "low" })
  expect(parseAgent("---\r\nname: 'build helper'\r\nmodel: own/a#b\r\n---\r\n")).toEqual({
    name: "build helper",
    model: "own/a#b",
  })
  expect(parseAgent("---\nname: build helper # own\nmodel: >-\n  own/a\n---\n")).toEqual({
    name: "build helper",
  })
  expect(parseAgent("model: own/a")).toEqual({})
})

test("reads comments and trailing commas", () => {
  const text = `{
    // "model": "old/a",
    "model": "own/a", /* the
    main one */
    "provider": { "own": { "options": { "baseURL": "http://own/v1", "name": "a, ] // \\"b\\"", }, }, },
  }`
  expect(parse(text)).toEqual({
    model: "own/a",
    provider: { own: { options: { baseURL: "http://own/v1", name: 'a, ] // "b"' } } },
  })
})

test("keeps the references to files and variables working in another directory", () => {
  const keys = ["{file:./key}", "{file:~/key}", "{file:/key}", "{file:{env:HOME}/key}", "{env:KEY}"]
  expect(parse(JSON.stringify({ keys })).keys).toEqual([
    "{file:/config/key}",
    "{file:/home/me/key}",
    "{file:/key}",
    "{file:/home/me/key}",
    "{env:KEY}",
  ])
})

test("reports a configuration that it cannot read", () => {
  expect(() => parse("{ model }")).toThrow("'/config/opencode.jsonc'")
})
