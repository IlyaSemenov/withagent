import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { directives } from "./agents/directives.ts"
import { installFakeAgents } from "./fake-agent/install.ts"

const cliPath = join(import.meta.dirname, "../src/cli.ts")

let directory: string
let env: Record<string, string>

beforeAll(async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), "withagent-cli-")))
  env = await installFakeAgents(directory)
})

afterAll(() => rm(directory, { recursive: true, force: true }))

/** Starts the CLI on Node.js; the input is left open when `input` is undefined. */
function startCli(args: string[], input?: string) {
  const child = spawn("node", [cliPath, ...args], {
    cwd: directory,
    env: { ...process.env, ...env },
  })
  if (input !== undefined) child.stdin.end(input)
  const stdout = child.stdout.setEncoding("utf8").toArray()
  const stderr = child.stderr.setEncoding("utf8").toArray()
  const finished = once(child, "exit").then(async ([exitCode]) => ({
    exitCode: exitCode as number | null,
    stdout: (await stdout).join(""),
    stderr: (await stderr).join(""),
  }))
  return { child, finished }
}

function runCli(args: string[], input = "") {
  return startCli(args, input).finished
}

describe("prompt", () => {
  test.concurrent("comes from the argument, and only the answer goes to stdout", async () => {
    const result = await runCli(["codex", directives.say("hello")])
    expect(result).toEqual({
      exitCode: 0,
      stdout: "answer #1 hello\n",
      stderr: expect.stringMatching(/^session: [\w-]+\n$/),
    })
  })

  test.concurrent("comes from stdin", async () => {
    expect((await runCli(["pi"], directives.say("from stdin"))).stdout).toBe(
      "answer #1 from stdin\n",
    )
  })

  test.concurrent("combines the argument with stdin", async () => {
    // The fake agent obeys the last directive.
    expect((await runCli(["pi", directives.say("argument")], directives.say("stdin"))).stdout).toBe(
      "answer #1 stdin\n",
    )
  })

  test.concurrent("waits for slow stdin and tells about it", async () => {
    const { child, finished } = startCli(["pi", directives.say("argument")])
    await once(child.stderr, "data")
    child.stdin.end(directives.say("slow stdin"))
    expect(await finished).toMatchObject({
      exitCode: 0,
      stdout: "answer #1 slow stdin\n",
      stderr: expect.stringContaining("warning: Waiting for stdin."),
    })
  }, 15_000)

  test.concurrent("can start with a dash in stdin", async () => {
    const prompt = `--explain ${directives.say("dash")}`
    const { exitCode, stderr } = await runCli(["pi", prompt])
    expect([exitCode, stderr]).toEqual([
      2,
      expect.stringMatching(/ Pass a prompt that starts with a dash through stdin\.\n/),
    ])
    expect(stderr).not.toContain("after '--'")
    expect((await runCli(["pi"], prompt)).stdout).toBe("answer #1 dash\n")
  })

  test.concurrent("is required", async () => {
    expect(await runCli(["pi"])).toMatchObject({
      exitCode: 2,
      stdout: "",
      stderr: expect.stringContaining("Pass a prompt"),
    })
  })
})

describe("output", () => {
  test.concurrent("is one JSON object with --json, and its session can be resumed", async () => {
    const result = JSON.parse((await runCli(["claude", "--json", directives.say("one")])).stdout)
    expect(result).toEqual({
      ok: true,
      agent: "claude",
      sessionId: expect.any(String),
      text: "answer #1 one",
      usage: { inputTokens: 10, outputTokens: 7 },
    })
    expect(
      (await runCli(["claude", "--resume", result.sessionId, directives.say("two")])).stdout,
    ).toBe("answer #2 two\n")
  })

  test.concurrent("is the answer for the schema of a file", async () => {
    await writeFile(join(directory, "schema.json"), JSON.stringify({ type: "object" }))
    const args = ["codex", "--isolated", "--output-schema", "schema.json"]
    const prompt = directives.json({ count: 2 })
    expect((await runCli([...args, prompt])).stdout).toBe('{"count":2}\n')
    expect(JSON.parse((await runCli([...args, "--json", prompt])).stdout)).toMatchObject({
      ok: true,
      text: '{"count":2}',
      output: { count: 2 },
    })
  })

  test.concurrent("is a stream of events with --jsonl", async () => {
    const { stdout } = await runCli([
      "opencode",
      "--jsonl",
      "--permissions",
      "full",
      directives.run("echo output"),
    ])
    const lines = stdout.trimEnd().split("\n")
    const events = lines.map(line => JSON.parse(line))
    expect(events[0].type).toBe("session")
    expect(events.map(({ type }) => type)).toContain("tool_end")
    expect(events.at(-1)).toMatchObject({ type: "result", ok: true, text: "tool said: output\n" })
    expect(events.some(event => "raw" in event)).toBe(false)
  })

  test.concurrent("describes a failure in the same format", async () => {
    const missing = "00000000-0000-4000-8000-000000000000"
    const { exitCode, stdout } = await runCli([
      "codex",
      "--json",
      "--resume",
      missing,
      directives.say("hello"),
    ])
    expect(exitCode).toBe(1)
    expect(JSON.parse(stdout)).toMatchObject({
      ok: false,
      error: { code: "session_not_found", agent: "codex", sessionId: missing },
    })

    const usage = await runCli(["gemini", "--jsonl", "hello"])
    expect(usage.exitCode).toBe(2)
    expect(JSON.parse(usage.stdout)).toMatchObject({
      type: "result",
      ok: false,
      error: { code: "invalid_options" },
    })
  })

  test.concurrent("explains a failure on stderr by default", async () => {
    expect(await runCli(["pi", "DO:CRASH"])).toEqual({
      exitCode: 1,
      stdout: "",
      stderr: expect.stringMatching(
        /error: The agent exited unexpectedly with code 3\.\nfatal: out of luck\n$/,
      ),
    })
  })
})

describe("exit", () => {
  test.concurrent("tells a timeout", async () => {
    expect(await runCli(["pi", "--timeout", "1.5s", directives.stall])).toMatchObject({
      exitCode: 124,
      stdout: "",
    })
  })

  test.concurrent("counts the wait for stdin against the timeout", async () => {
    const { child, finished } = startCli(["pi", "--timeout", "500ms"])
    child.stdin.write("the start of a prompt")
    expect(await finished).toMatchObject({ exitCode: 124, stdout: "" })
    child.stdin.destroy()
  })

  test.concurrent("does not wait for silent stdin after the timeout", async () => {
    const { child, finished } = startCli(["pi", "--timeout", "500ms", directives.say("hello")])
    const { exitCode, stderr } = await finished
    expect([exitCode, stderr]).toEqual([124, "error: The prompt did not come in time.\n"])
    child.stdin.destroy()
  })

  test.concurrent("rejects a timeout over the limit before it reads stdin", async () => {
    const { child, finished } = startCli(["pi", "--timeout", "2147483648ms"])
    const { exitCode, stderr } = await finished
    expect([exitCode, stderr]).toEqual([
      2,
      expect.stringMatching(/^error: Duration '2147483648ms' is too long/),
    ])
    child.stdin.destroy()

    expect(
      (await runCli(["pi", "--timeout", "2147483647ms", directives.say("hello")])).exitCode,
    ).toBe(0)
  })

  test.concurrent.each([
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const)("stops the agent on %s", async (signal, exitCode) => {
    const { child, finished } = startCli(["pi", "--jsonl", directives.stall], "")
    await once(child.stdout, "data")
    child.kill(signal)
    const result = await finished
    expect(result.exitCode).toBe(exitCode)
    expect(JSON.parse(result.stdout.trimEnd().split("\n").at(-1) ?? "")).toMatchObject({
      ok: false,
      error: { code: "cancelled" },
    })
  })

  test.concurrent("tells success when the answer completes despite SIGINT", async () => {
    const { child, finished } = startCli(["pi", "--jsonl", "DO:FINISH_ON_INTERRUPT"], "")
    child.stdout.on("data", chunk => {
      if (String(chunk).includes('"type":"text"')) child.kill("SIGINT")
    })
    const { exitCode, stdout } = await finished
    expect(exitCode).toBe(0)
    expect(JSON.parse(stdout.trimEnd().split("\n").at(-1) ?? "")).toMatchObject({
      ok: true,
      text: "almost done",
    })
  })

  test.concurrent("rejects a wrong command line", async () => {
    for (const args of [
      [],
      ["pi", "two", "prompts"],
      ["pi", "--unknown"],
      ["pi", "--timeout", "90", "hello"],

      ["pi", "--json", "--jsonl", "hello"],
    ]) {
      expect((await runCli(args)).exitCode).toBe(2)
    }
    for (const args of [
      ["pi", "--permissions", "read-only"],
      ["pi", "--system-prompt", "Translate."],
    ]) {
      expect((await runCli([...args, "hello"])).exitCode).toBe(2)
    }
    const { exitCode, stderr } = await runCli(["codex", "--output-schema", "missing.json", "hello"])
    expect([exitCode, stderr]).toEqual([
      2,
      expect.stringContaining("Cannot read the schema from 'missing.json'"),
    ])
  }, 15_000)
})

test.concurrent("reports a missing executable passed with --executable", async () => {
  const { exitCode, stderr } = await runCli(["pi", "--executable", "/missing/pi", "hello"])
  expect([exitCode, stderr]).toEqual([
    1,
    expect.stringContaining("Command '/missing/pi' is not found"),
  ])
})

test.concurrent("isolates the session with --isolated", async () => {
  const args = ["pi", "--isolated", "--system-prompt", "CANARY_PROMPT", directives.context]
  expect((await runCli(args)).stdout).toBe("tools: none; canaries: CANARY_PROMPT\n")
})

test.concurrent("passes arguments after -- to the agent", async () => {
  const { stderr, exitCode } = await runCli([
    "pi",
    directives.say("hello"),
    "--",
    "--session",
    "missing",
  ])
  expect([exitCode, stderr]).toEqual([
    1,
    expect.stringContaining("No session found matching 'missing'"),
  ])
})

test.concurrent("shows the help and the version", async () => {
  expect(await runCli(["--help"])).toMatchObject({
    exitCode: 0,
    stdout: expect.stringMatching(/^Usage: withagent <agent>/),
  })
  expect((await runCli(["--version"])).stdout).toMatch(/^\d+\.\d+\.\d+\n$/)
})
