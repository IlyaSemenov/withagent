// Sessions, turns, and processes in cases that a real agent shows only by chance.
// The fake pi stands for every agent, since its protocol is the simplest; the other fakes appear where their protocols matter.

import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { runInNewContext } from "node:vm"

import {
  type AgentError,
  createSession,
  execute,
  type ExecuteOptions,
  type PermissionRequest,
  type SessionOptions,
} from "withagent"

import { directives } from "./agents/directives.ts"
import { installFakeAgents } from "./fake-agent/install.ts"

const packageUrl = new URL("../src/index.ts", import.meta.url).href

let directory: string
let env: Record<string, string>
let base: SessionOptions

beforeAll(async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), "withagent-lifecycle-")))
  env = await installFakeAgents(directory)
  base = { agent: "pi", cwd: directory, env }
})

afterAll(() => rm(directory, { recursive: true, force: true }))

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitForExit(pid: number): Promise<void> {
  for (const deadline = Date.now() + 5_000; isRunning(pid) && Date.now() < deadline;)
    await delay(50)
  expect(isRunning(pid)).toBe(false)
}

async function catchError(promise: Promise<unknown>): Promise<AgentError> {
  return promise.then(
    () => {
      throw new Error("The promise must reject.")
    },
    error => error as AgentError,
  )
}

/** Runs a script on Node.js, for which the package is written; the tests themselves run on Bun. */
function startNodeScript(body: string) {
  const options = JSON.stringify(base)
  const script = `import { createSession, execute } from ${JSON.stringify(packageUrl)}\nconst options = ${options}\n${body}`
  return spawn("node", ["--input-type=module", "--eval", script], {
    stdio: ["ignore", "pipe", "inherit"],
  })
}

/** Runs a script that can replace functions of `childProcess` and `fsPromises` for the package, and returns its output. */
async function runPatchedNodeScript(body: string): Promise<string> {
  const host = startNodeScript(
    `import childProcess from "node:child_process"\nimport fsPromises from "node:fs/promises"\nimport { syncBuiltinESMExports } from "node:module"\n${body}`,
  )
  const exited = once(host, "exit")
  let output = ""
  for await (const chunk of host.stdout) output += String(chunk)
  expect(await exited).toEqual([0, null])
  return output
}

const denyAll = () => "deny"

describe("options", () => {
  test.concurrent.each([
    ["an unknown agent", { agent: "gemini" }, "invalid_options"],
    ["an unknown permission mode", { permissions: "readonly" }, "invalid_options"],
    ["a missing directory", { cwd: "/missing" }, "invalid_options"],
    ["an empty session ID", { resume: "" }, "invalid_options"],
    ["a session ID that looks like an option", { resume: "--continue" }, "invalid_options"],
    ["a timeout of zero", { timeoutMs: 0 }, "invalid_options"],
    ["a timeout over the limit", { timeoutMs: 2_147_483_648 }, "invalid_options"],
    ["a startup timeout of null", { startupTimeoutMs: null }, "invalid_options"],
    ["an empty prompt", { prompt: " " }, "invalid_options"],
    ["an empty executable", { executable: "" }, "invalid_options"],
    [
      "a model of OpenCode without a provider",
      { agent: "opencode", model: "glm" },
      "invalid_options",
    ],
    ["a handler for an agent that never asks", { onPermissionRequest: denyAll }, "unsupported"],
    ["a schema that is not an object", { agent: "claude", outputSchema: [] }, "invalid_options"],
    [
      "a schema that is not plain data",
      { agent: "claude", outputSchema: { parse() {} } },
      "invalid_options",
    ],
    ["a value of `isolated` that is not a boolean", { isolated: "yes" }, "invalid_options"],
    ["a system prompt without isolation", { systemPrompt: "Translate." }, "invalid_options"],
    ["an empty system prompt", { isolated: true, systemPrompt: " " }, "invalid_options"],
    ["isolation of a resumed conversation", { isolated: true, resume: "1" }, "invalid_options"],
    ["isolation with permissions", { isolated: true, permissions: "full" }, "invalid_options"],
    [
      "isolation with a handler",
      { agent: "claude", isolated: true, onPermissionRequest: denyAll },
      "invalid_options",
    ],
    ["an agent that is not installed", { env: { PATH: "/missing" } }, "agent_not_found"],
    ["a missing executable", { executable: "/missing/pi" }, "agent_not_found"],
  ])("rejects %s", async (_, override, code) => {
    const options = { ...base, prompt: directives.say("hello"), ...override } as Parameters<
      typeof execute
    >[0]
    expect(await catchError(execute(options))).toMatchObject({ name: "AgentError", code })
  })

  test.concurrent("names the agent that is not installed", async () => {
    const error = await catchError(
      execute({ agent: "claude", prompt: "Hello", env: { PATH: "/missing" } }),
    )
    expect(error.message).toStartWith("Claude Code is not installed")
  })

  test.concurrent("rejects a startup timeout of null in a session", async () => {
    const options = { ...base, startupTimeoutMs: null } as unknown as Parameters<
      typeof createSession
    >[0]
    expect(await catchError(createSession(options))).toMatchObject({ code: "invalid_options" })
  })
})

test.concurrent("accepts the longest timeout", async () => {
  const timeoutMs = 2_147_483_647
  expect((await execute({ ...base, prompt: directives.say("hello"), timeoutMs })).text).toBe(
    "answer #1 hello",
  )
})

test.concurrent("runs the given executable by its name or path", async () => {
  const path = join(directory, "bin", "pi-nightly")
  await writeFile(path, `#!/bin/sh\nexec pi --model nightly "$@"\n`, { mode: 0o755 })
  // The agent runs in another directory than the current one.
  for (const executable of ["pi-nightly", path, relative(process.cwd(), path)]) {
    const { text } = await execute({ ...base, executable, prompt: directives.settings })
    expect(text).toBe("nightly undefined")
  }
})

describe("isolation", () => {
  test.concurrent.each(["claude", "codex", "opencode", "pi"] as const)(
    "is refused by a version of %s that does not support it",
    async agent => {
      const options: SessionOptions = {
        ...base,
        agent,
        env: { ...env, FAKE_VERSION: "old" },
      }
      expect((await execute({ ...options, prompt: directives.say("hello") })).text).toBe(
        "answer #1 hello",
      )
      expect(await catchError(createSession({ ...options, isolated: true }))).toMatchObject({
        code: "unsupported",
      })
    },
  )

  test.concurrent("keeps the login and the settings of pi, but not its packages", async () => {
    const agentDirectory = join(directory, "pi-agent")
    await mkdir(agentDirectory)
    await writeFile(join(agentDirectory, "auth.json"), "{}")
    const settings = { defaultModel: "own", packages: ["npm:own"] }
    await writeFile(join(agentDirectory, "settings.json"), `\n${JSON.stringify(settings)}`)
    const wrapper = join(directory, "pi-listing")
    const log = join(directory, "pi-listing.log")
    await writeFile(
      wrapper,
      `#!/bin/sh\ncd "$PI_CODING_AGENT_DIR" && ls > '${log}' && readlink auth.json >> '${log}' && cat settings.json >> '${log}'\nexec pi "$@"\n`,
      { mode: 0o755 },
    )
    const options = { ...base, env: { ...env, PI_CODING_AGENT_DIR: agentDirectory } }
    await execute({
      ...options,
      executable: wrapper,
      isolated: true,
      prompt: directives.say("hello"),
    })
    expect(await Bun.file(log).text()).toBe(
      `auth.json\nsettings.json\n${agentDirectory}/auth.json\n{"defaultModel":"own"}`,
    )
  })

  test.concurrent("is refused when an organization adds its own configuration to OpenCode", async () => {
    const opening = createSession({
      ...base,
      agent: "opencode",
      isolated: true,
      env: { ...env, FAKE_MANAGED_CONFIG: "1" },
    })
    expect(await catchError(opening)).toMatchObject({
      code: "unsupported",
      message: expect.stringContaining("mcp"),
    })
  })

  test.concurrent.each(["opencode", "pi"])("leaves no temporary files of %s", async agent => {
    const temporary = join(directory, `temporary-${agent}`)
    await mkdir(temporary)
    const output = await runPatchedNodeScript(`
      import { readdirSync } from "node:fs"
      process.env.TMPDIR = ${JSON.stringify(temporary)}
      const isolated = { ...options, agent: "${agent}", isolated: true }
      const session = await createSession(isolated)
      console.log(readdirSync(process.env.TMPDIR).length)
      await session.close()
      console.log(readdirSync(process.env.TMPDIR).length)
      await createSession({ ...isolated, executable: "/missing/agent" }).catch(error => console.log(error.code))
      await createSession({ ...isolated, env: { ...options.env, FAKE_VERSION: "old" } }).catch(error => console.log(error.code))
    `)
    expect(output).toBe("1\n0\nagent_not_found\nunsupported\n")
    expect(await readdir(temporary)).toEqual([])
  })
})

describe("session", () => {
  test.concurrent("tells its state and process", async () => {
    const session = await createSession(base)
    expect(session.state).toBe("idle")
    expect(isRunning(session.pid)).toBe(true)

    const turn = session.send(directives.say("hello"))
    expect(session.state).toBe("busy")
    await turn
    expect(session.state).toBe("idle")

    await session.close()
    expect(session.state).toBe("closed")
    expect(isRunning(session.pid)).toBe(false)
  })

  test.concurrent("keeps the options that it was opened with", async () => {
    const createOptions = () => {
      const nativeArgs: string[] = []
      const ownEnv: Record<string, string> = { ...env }
      const options: ExecuteOptions = {
        ...base,
        agent: "claude",
        nativeArgs,
        env: ownEnv,
        prompt: directives.run("echo done"),
      }
      // Any of these would let the command run or break the start.
      const change = () => {
        nativeArgs.push("--dangerously-skip-permissions")
        ownEnv.PATH = "/missing"
        options.permissions = "full"
        options.signal = AbortSignal.abort()
      }
      return { options, change }
    }
    const { options: options1, change: change1 } = createOptions()
    const opening = createSession(options1)
    change1()
    await using session = await opening
    expect((await session.send(options1.prompt)).text).toBe("tool said: denied")

    const { options: options2, change: change2 } = createOptions()
    const turn = execute(options2)
    change2()
    expect((await turn).text).toBe("tool said: denied")
  })

  test.concurrent("reads the options that an object inherits", async () => {
    class ReviewerOptions {
      agent = "claude" as const
      cwd = directory
      env = env
      prompt = directives.run(`touch '${join(directory, "reviewer")}'; echo $((1234 * 5678))`)
      get permissions() {
        return "read-only" as const
      }
    }
    const options = new ReviewerOptions()
    await using session = await createSession(options)
    const results = [await execute(options), await session.send(options.prompt)]
    expect(results.map(({ text }) => text)).toEqual(Array(2).fill("tool said: 7006652\n"))
    expect(await Bun.file(join(directory, "reviewer")).exists()).toBe(false)
  })

  test.concurrent("reports options that cannot be read", async () => {
    const createOptions = (name: string) =>
      Object.defineProperty({ ...base, prompt: directives.say("hello") }, name, {
        get() {
          throw new Error("bug in the getter")
        },
      })
    await using session = await createSession(base)
    const calls = [
      createSession(createOptions("env")),
      ...["env", "prompt", "timeoutMs", "onEvent"].map(name => execute(createOptions(name))),
      ...["signal", "timeoutMs", "onEvent"].map(name =>
        session.send(directives.say("hello"), createOptions(name)),
      ),
    ]
    for (const call of calls)
      expect(await catchError(call)).toMatchObject({ name: "AgentError", code: "invalid_options" })
    // `String` fails for both.
    const unprintable = Object.create(null)
    for (const cause of [unprintable, Object.assign(new Error(), { message: unprintable })]) {
      const options = Object.defineProperty({ ...base, prompt: "" }, "prompt", {
        get() {
          throw cause
        },
      })
      const error = await catchError(execute(options))
      expect([error.name, error.code, error.cause === cause]).toEqual([
        "AgentError",
        "invalid_options",
        true,
      ])
    }
    expect((await session.send(directives.say("next"))).text).toBe("answer #1 next")
  })

  // The native record of a turn can be large.
  test.concurrent.each(["claude", "codex", "opencode", "pi"] as const)(
    "releases earlier results of %s",
    async agent => {
      await using session = await createSession({ ...base, agent })
      const records: WeakRef<object>[] = []
      for (let turn = 0; turn < 10; turn++) {
        const { raw } = await session.send(directives.say("hello"))
        records.push(new WeakRef(raw as object))
      }
      // A weak reference keeps its target until the current task ends.
      await delay(20)
      Bun.gc(true)
      // The adapter keeps the last turn, and the collector can miss a stray value on the stack.
      expect(records.filter(record => record.deref()).length).toBeLessThan(4)
    },
  )

  test.concurrent("refuses a second turn while one is running", async () => {
    await using session = await createSession(base)
    const turn = session.send(directives.say("one"))
    expect(await catchError(session.send(directives.say("two")))).toMatchObject({
      code: "session_busy",
    })
    expect((await turn).text).toBe("answer #1 one")
  })

  test.concurrent("runs independently of other sessions", async () => {
    const results = await Promise.all(
      ["a", "b", "c"].map(text => execute({ ...base, prompt: directives.say(text) })),
    )
    expect(results.map(({ text }) => text)).toEqual(["answer #1 a", "answer #1 b", "answer #1 c"])
    expect(new Set(results.map(({ sessionId }) => sessionId)).size).toBe(3)
  })

  test.concurrent("closes once, and refuses turns after that", async () => {
    const session = await createSession(base)
    await Promise.all([session.close(), session.close()])
    await session.close()
    expect(await catchError(session.send(directives.say("late")))).toMatchObject({
      code: "session_closed",
    })
  })

  test.concurrent("rejects the running turn when it closes", async () => {
    const session = await createSession(base)
    const turn = catchError(session.send(directives.stall))
    await delay(100)
    await session.close()
    expect(await turn).toMatchObject({ code: "session_closed" })
  })

  test.concurrent("does not send the prompt when the session closes at once", async () => {
    const log = join(directory, "closed.log")
    const session = await createSession({ ...base, env: { ...env, FAKE_LOG: log } })
    const turn = catchError(session.send(directives.say("late")))
    await session.close()
    expect(await turn).toMatchObject({ code: "session_closed" })
    expect(await Bun.file(log).text()).not.toContain("prompt")
  })

  test.concurrent("does not send the prompt when an event handler closes the session", async () => {
    const log = join(directory, "closed-by-handler.log")
    const session = await createSession({ ...base, env: { ...env, FAKE_LOG: log } })
    await session.send(`DIALOG_AFTER_TURN ${directives.say("one")}`)
    const turn = session.send(directives.say("late"), {
      onEvent: ({ type }) => type === "warning" && void session.close(),
    })
    expect(await catchError(turn)).toMatchObject({ code: "session_closed" })
    await session.close()
    expect((await Bun.file(log).text()).match(/prompt/g)).toHaveLength(1)
  })

  test.concurrent("discards an answer that completes after it is closed", async () => {
    const session = await createSession(base)
    const controller = new AbortController()
    const started = Promise.withResolvers<void>()
    const turn = catchError(
      session.send("DO:FINISH_ON_SIGTERM", {
        signal: controller.signal,
        onEvent: ({ type }) => type === "text" && started.resolve(),
      }),
    )
    await started.promise
    controller.abort()
    // Makes the abort the first reason; the agent answers only when `close` stops it.
    await delay(0)
    await session.close()
    expect(await turn).toMatchObject({ code: "cancelled" })
  }, 15_000)
})

describe("startup", () => {
  test.concurrent("is limited, and leaves no process", async () => {
    const pidFile = join(directory, "hanging.pid")
    const bin = join(directory, "hanging")
    await mkdir(bin)
    await writeFile(
      join(bin, "pi"),
      `#!/bin/sh\necho $$ > '${pidFile}'\ntrap '' TERM\nwhile :; do sleep 1; done\n`,
      { mode: 0o755 },
    )
    const opening = createSession({
      ...base,
      env: { ...env, PATH: `${bin}:${env.PATH}` },
      startupTimeoutMs: 1_500,
    })

    expect(await catchError(opening)).toMatchObject({ code: "timeout" })
    expect(isRunning(Number(await Bun.file(pidFile).text()))).toBe(false)
  }, 15_000)

  // A sandbox of macOS can forbid the command, and the runtimes throw this error instead of emitting it.
  test.concurrent("reports a command that cannot start", async () => {
    const output = await runPatchedNodeScript(`
      childProcess.spawn = () => { throw new Error("spawn EPERM") }
      syncBuiltinESMExports()
      const error = await createSession(options).catch(error => error)
      console.log(error.name, error.code, error.message)
    `)
    expect(output).toBe("AgentError agent_failed Command 'pi' failed to start: spawn EPERM\n")
  })

  // Without the watchdog, the agent would outlive a killed host.
  test.concurrent.each([
    ["throws", '() => { throw new Error("spawn EPERM") }'],
    ["emits an error", '() => spawn("/missing", { stdio: "ignore" })'],
  ])("stops the agent when the start of its watchdog %s", async (_, failToSpawn) => {
    const output = await runPatchedNodeScript(`
      const { spawn } = childProcess
      const failToSpawn = ${failToSpawn}
      let pid
      childProcess.spawn = (command, ...rest) => {
        if (command === "/bin/sh") return failToSpawn()
        const child = spawn(command, ...rest)
        pid = child.pid
        return child
      }
      syncBuiltinESMExports()
      const { code, message } = await createSession(options).catch(error => error)
      console.log(JSON.stringify({ code, message, pid }))
    `)
    const { code, message, pid } = JSON.parse(output)
    expect([code, message]).toEqual([
      "agent_failed",
      expect.stringMatching(/^Cannot start the watchdog of 'pi': spawn .*E/),
    ])
    expect(isRunning(pid)).toBe(false)
  })

  test.concurrent("fails when the provider of Codex cannot enforce the schema", async () => {
    const options = { ...base, agent: "codex", outputSchema: { type: "object" } } as const
    const opening = createSession({ ...options, env: { ...env, FAKE_PROVIDER: "own" } })
    expect(await catchError(opening)).toMatchObject({ code: "unsupported" })
  })

  test.concurrent("fails when the agent does not tell the session ID", async () => {
    const opening = createSession({ ...base, env: { ...env, FAKE_SESSION_ID: "missing" } })
    expect(await catchError(opening)).toMatchObject({ code: "protocol_error" })
  })

  test.concurrent("counts against the timeout of `execute`", async () => {
    const startedAt = performance.now()
    const turn = execute({
      ...base,
      env: { ...env, FAKE_STARTUP: "hang" },
      prompt: directives.say("hello"),
      timeoutMs: 500,
    })
    expect(await catchError(turn)).toMatchObject({ code: "timeout" })
    // The agent ignores SIGTERM, so it takes two seconds more to kill it.
    expect(performance.now() - startedAt).toBeLessThan(5_000)
  }, 15_000)

  test.concurrent.each(["resolve", "reject"])(
    "is limited on a slow file system, where a late %s changes nothing",
    async outcome => {
      const output = await runPatchedNodeScript(`
      fsPromises.realpath = path => new Promise((resolve, reject) => setTimeout(${outcome}, 500, path))
      syncBuiltinESMExports()
      const startedAt = performance.now()
      const code = await createSession({ ...options, startupTimeoutMs: 50 }).catch(error => error.code)
      console.log(code, performance.now() - startedAt < 400)
    `)
      expect(output).toBe("timeout true\n")
    },
  )

  test.concurrent("can be cancelled", async () => {
    const opening = createSession({
      ...base,
      env: { ...env, FAKE_STARTUP: "hang" },
      signal: AbortSignal.timeout(200),
    })
    expect(await catchError(opening)).toMatchObject({ code: "cancelled" })
  }, 15_000)

  test.concurrent("can be cancelled while the process is being created", async () => {
    const output = await runPatchedNodeScript(`
      const controller = new AbortController()
      const { spawn } = childProcess
      childProcess.spawn = (...args) => {
        controller.abort()
        const child = spawn(...args)
        // The watchdog is not an agent.
        if (args[0] === "pi") child.stdin.write = () => console.log("sent")
        return child
      }
      syncBuiltinESMExports()
      await createSession({ ...options, signal: controller.signal }).catch(error => console.log(error.code))
    `)
    expect(output).toBe("cancelled\n")
  })

  test.concurrent("does not begin when the signal has been aborted", async () => {
    expect(await catchError(createSession({ ...base, signal: AbortSignal.abort() }))).toMatchObject(
      { code: "cancelled" },
    )
  })
})

describe("turn", () => {
  test.concurrent("fails at once when the agent crashes", async () => {
    await using session = await createSession(base)
    expect(await catchError(session.send("DO:CRASH"))).toMatchObject({
      code: "agent_failed",
      exitCode: 3,
      stderr: "fatal: out of luck",
      partialText: "about to crash",
      sessionId: session.id,
    })
    expect(session.state).toBe("closed")
  })

  test.concurrent("fails when the agent closes its output but keeps running", async () => {
    await using session = await createSession(base)
    expect(await catchError(session.send("DO:CLOSE_OUTPUT"))).toMatchObject({
      code: "protocol_error",
      partialText: "last words",
    })
    expect(session.state).toBe("closed")
    expect(isRunning(session.pid)).toBe(false)
  }, 15_000)

  test.concurrent("closes the session when the agent does not stop", async () => {
    const session = await createSession(base)
    expect(await catchError(session.send("DO:IGNORE_SIGNALS", { timeoutMs: 300 }))).toMatchObject({
      code: "timeout",
      partialText: "stuck",
    })
    expect(session.state).toBe("closed")
    expect(isRunning(session.pid)).toBe(false)
  }, 20_000)

  test.concurrent.each(["pi", "opencode"] as const)(
    "returns an answer of %s that completes right after the timeout",
    async agent => {
      await using session = await createSession({ ...base, agent })
      expect((await session.send("DO:FINISH_ON_INTERRUPT", { timeoutMs: 300 })).text).toBe(
        "almost done",
      )
      expect((await session.send(directives.say("next"))).text).toBe("answer #2 next")
    },
  )

  test.concurrent("is cancelled by an error in `onEvent`, and leaves the session usable", async () => {
    await using session = await createSession(base)
    const cause = new Error("bug in the callback")
    const turn = session.send(directives.stall, {
      onEvent({ type }) {
        if (type === "text") throw cause
      },
    })
    expect(await catchError(turn)).toMatchObject({ code: "cancelled", cause })
    expect((await session.send(directives.say("next"))).text).toBe("answer #2 next")
  })

  test.concurrent("does not reach the agent after an error in the first event", async () => {
    await using session = await createSession(base)
    const turn = session.send(directives.say("one"), {
      onEvent() {
        throw new Error("bug in the callback")
      },
    })
    expect(await catchError(turn)).toMatchObject({ code: "cancelled" })
    expect((await session.send(directives.say("two"))).text).toBe("answer #1 two")
  })

  test.concurrent("reports an error in `onEvent` even when the answer completes", async () => {
    let text = ""
    const turn = execute({
      ...base,
      prompt: directives.say("hello"),
      onEvent(event) {
        if (event.type === "text") text += event.text
        if (text === "answer #1 hello") throw new Error("bug in the callback")
      },
    })
    expect(await catchError(turn)).toMatchObject({
      code: "cancelled",
      partialText: "answer #1 hello",
    })
  })

  test.concurrent("is cancelled by a rejection of an async `onEvent`", async () => {
    const cause = new Error("bug in the callback")
    const turn = execute({
      ...base,
      prompt: directives.stall,
      async onEvent({ type }) {
        await delay(1)
        if (type === "text") throw cause
      },
    })
    expect(await catchError(turn)).toMatchObject({ code: "cancelled", cause })
  })

  test.concurrent("is cancelled by a rejection of a promise from another realm", async () => {
    const onEvent = runInNewContext(`async ({ type }) => { if (type === "text") throw "bug" }`)
    const turn = execute({ ...base, prompt: directives.stall, onEvent })
    expect(await catchError(turn)).toMatchObject({ code: "cancelled", cause: "bug" })
  })

  test.concurrent("reads characters split between chunks, and skips lines outside the protocol", async () => {
    expect((await execute({ ...base, prompt: "DO:NOISE" })).text).toBe(
      "line\u2028separator, \u{1f680}\n",
    )
  })

  test.concurrent("completes without an answer when an extension of pi handles the prompt", async () => {
    expect((await execute({ ...base, prompt: "/handled" })).text).toBe("")
  })

  test.concurrent("fails when it switches the conversation of pi", async () => {
    await using session = await createSession(base)
    await session.send(directives.say("one"))
    expect(await catchError(session.send("/switch"))).toMatchObject({
      code: "session_mismatch",
      sessionId: session.id,
    })
    expect(session.state).toBe("closed")
    const resumed = await execute({ ...base, resume: session.id, prompt: directives.say("two") })
    expect(resumed.text).toBe("answer #2 two")
  })

  test.concurrent("does not reach another conversation that pi has switched to", async () => {
    await using session = await createSession(base)
    await session.send(`SWITCH_AFTER_TURN ${directives.say("one")}`)
    const events: string[] = []
    const turn = session.send(directives.say("two"), { onEvent: ({ type }) => events.push(type) })
    expect(await catchError(turn)).toMatchObject({ code: "session_mismatch" })
    expect(events).toEqual(["session"])
    expect(session.state).toBe("closed")
  })

  test.concurrent("closes the session when it is cancelled after pi has switched the conversation", async () => {
    await using session = await createSession(base)
    await session.send(`SWITCH_AFTER_TURN ${directives.say("one")}`)
    const controller = new AbortController()
    const turn = session.send(directives.say("two"), { signal: controller.signal })
    controller.abort()
    expect(await catchError(turn)).toMatchObject({ code: "cancelled" })
    expect(session.state).toBe("closed")
  })

  test.concurrent("closes the session when an answer after the timeout comes from another conversation of pi", async () => {
    await using session = await createSession(base)
    const turn = session.send("SWITCH_IN_TURN DO:FINISH_ON_INTERRUPT", { timeoutMs: 300 })
    expect(await catchError(turn)).toMatchObject({ code: "timeout", partialText: "almost " })
    expect(session.state).toBe("closed")
  })

  test.concurrent("fails when pi closes its output before it confirms the conversation of the answer", async () => {
    await using session = await createSession(base)
    const turn = session.send(`CLOSE_OUTPUT_AFTER_TURN ${directives.say("one")}`)
    expect(await catchError(turn)).toMatchObject({
      code: "protocol_error",
      partialText: "answer #1 one",
    })
  }, 15_000)

  test.concurrent("returns the answer when an extension shuts pi down right after it", async () => {
    await using session = await createSession(base)
    const { text } = await session.send(`EXIT_AFTER_TURN ${directives.say("bye")}`)
    expect(text).toBe("answer #1 bye")
    expect(session.state).toBe("closed")
  })

  test.concurrent("completes without an answer when pi ends it after a tool call", async () => {
    expect((await execute({ ...base, prompt: "DO:END_WITH_TOOL" })).text).toBe("")
  })

  test.concurrent("is cancelled in a tool call of pi, which reports no aborted message", async () => {
    const controller = new AbortController()
    const turn = execute({
      ...base,
      prompt: "DO:STALL_IN_TOOL",
      signal: controller.signal,
      onEvent: ({ type }) => type === "tool_start" && controller.abort(),
    })
    expect(await catchError(turn)).toMatchObject({ code: "cancelled" })
  })

  test.concurrent("does not wait for an answer to a dialog of a pi extension", async () => {
    const warnings: string[] = []
    await execute({
      ...base,
      prompt: `DIALOG ${directives.say("hello")}`,
      onEvent: event => event.type === "warning" && warnings.push(event.message),
    })
    expect(warnings).toEqual(["Dismissed the dialog of a pi extension: Proceed?"])
  })

  test.concurrent("fails when Claude Code answers in another conversation without using the schema", async () => {
    await using session = await createSession({
      ...base,
      agent: "claude",
      outputSchema: { type: "object" },
      env: { ...env, FAKE_RESULT_SESSION_ID: "another" },
    })
    expect(await catchError(session.send(directives.say("one")))).toMatchObject({
      code: "session_mismatch",
    })
    expect(session.state).toBe("closed")
  })

  test.concurrent("reports an answer that Claude Code has rejected and the model has corrected", async () => {
    const warnings: string[] = []
    const { output } = await execute({
      ...base,
      agent: "claude",
      outputSchema: { type: "object" },
      prompt: directives.json({ count: "two" }, { count: 2 }),
      onEvent: event => event.type === "warning" && warnings.push(event.message),
    })
    expect(output).toEqual({ count: 2 })
    expect(warnings).toEqual([
      "Claude Code rejected an answer: Output does not match required schema",
    ])
  })

  test.concurrent("does not take a result of a background task of Claude Code for the answer", async () => {
    const texts: string[] = []
    const result = await execute({
      ...base,
      agent: "claude",
      prompt: `BACKGROUND ${directives.say("mine")}`,
      onEvent: event => event.type === "text" && texts.push(event.text),
    })
    expect(result.text).toBe("answer #1 mine")
    expect(texts.join("")).toBe("answer #1 mine")
  })

  test.concurrent("does not fail with a background task of Claude Code", async () => {
    const prompt = `BACKGROUND_FAILURE ${directives.say("mine")}`
    expect((await execute({ ...base, agent: "claude", prompt })).text).toBe("answer #1 mine")
  })

  test.concurrent("stops behind a background task of Claude Code", async () => {
    await using session = await createSession({ ...base, agent: "claude" })
    const turn = session.send(`BACKGROUND_STALL ${directives.stall}`, { timeoutMs: 300 })
    expect(await catchError(turn)).toMatchObject({ code: "timeout" })
    expect((await session.send(directives.say("next"))).text).toBe("answer #2 next")
  })

  test.concurrent("reports the wrong credentials of Claude Code", async () => {
    const turn = execute({ ...base, agent: "claude", prompt: directives.failAuth })
    expect(await catchError(turn)).toMatchObject({
      code: "auth_required",
      message: "Not logged in · Please run /login",
    })
  })

  test.concurrent("asks the handler even when Codex is configured to approve by itself", async () => {
    const options: ExecuteOptions = {
      ...base,
      agent: "codex",
      env: { ...env, FAKE_REVIEWER: "auto_review" },
      prompt: directives.run("echo done"),
    }
    const { sessionId, text } = await execute(options)
    expect(text).toBe("tool said: done\n")
    for (const resume of [undefined, sessionId]) {
      const requests: PermissionRequest[] = []
      const result = await execute({
        ...options,
        resume,
        onPermissionRequest(request) {
          requests.push(request)
          return "deny"
        },
      })
      expect(result.text).toBe("tool said: denied")
      expect(requests).toEqual([expect.objectContaining({ description: "echo done" })])
    }
    // The choice of the handler does not stick to the conversation.
    expect((await execute({ ...options, resume: sessionId })).text).toBe("tool said: done\n")
  })

  test.concurrent("closes the session when the agent breaks the protocol", async () => {
    await using session = await createSession({ ...base, agent: "codex" })
    expect(await catchError(session.send("DO:MALFORMED"))).toMatchObject({ code: "protocol_error" })
    expect(session.state).toBe("closed")
  })

  test.concurrent("fails when the agent does not accept the answer to its request", async () => {
    const options: SessionOptions = {
      ...base,
      agent: "opencode",
      env: { ...env, FAKE_APPROVALS: "fail" },
    }
    const turn = execute({ ...options, prompt: directives.run("echo done") })
    expect(await catchError(turn)).toMatchObject({ code: "protocol_error" })
  })
})

describe("resume", () => {
  test.concurrent("does not accept a part of a session ID", async () => {
    const { sessionId } = await execute({ ...base, prompt: directives.say("one") })
    const opening = createSession({ ...base, resume: sessionId.slice(0, 13) })
    expect(await catchError(opening)).toMatchObject({ code: "session_not_found" })
  })

  test.concurrent("does not accept a file of a pi session or a name of a Claude Code one", async () => {
    expect(await catchError(createSession({ ...base, resume: "session.jsonl" }))).toMatchObject({
      code: "session_not_found",
    })
    expect(
      await catchError(createSession({ ...base, agent: "claude", resume: "my-session" })),
    ).toMatchObject({ code: "session_not_found" })
  })
})

describe("processes", () => {
  test.concurrent("started by the agent stop with it, even in a group of their own", async () => {
    const session = await createSession(base)
    const pids = (await session.send("DO:LEAVE_CHILDREN")).text.split(" ").map(Number)
    expect(pids.map(isRunning)).toEqual([true, true])
    await session.close()
    await Promise.all(pids.map(waitForExit))
  })

  test.concurrent("of the agent's group stop with it even without `ps`", async () => {
    const bin = join(directory, "no-ps")
    await mkdir(bin)
    await writeFile(join(bin, "ps"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
    const host = startNodeScript(
      `process.env.PATH = "${bin}:" + process.env.PATH\nconst { text } = await execute({ ...options, prompt: "DO:LEAVE_CHILDREN" })\nconsole.log(text)`,
    )
    const [output] = await once(host.stdout, "data")
    const [member, detached] = String(output).split(" ").map(Number) as [number, number]
    process.kill(detached)
    await waitForExit(member)
  })

  // A sandbox of macOS forbids `ps`, and the runtimes throw this error instead of passing it to the callback.
  test.concurrent("stop in a sandbox that forbids `ps`", async () => {
    const output = await runPatchedNodeScript(`
      childProcess.execFile = () => { throw new Error("spawn EPERM") }
      syncBuiltinESMExports()
      const session = await createSession(options)
      await session.close()
      console.log(session.pid)
    `)
    expect(isRunning(Number(output))).toBe(false)
  })

  test.concurrent.each(["pi", "opencode"])(
    "of %s stop when the host is killed",
    async agent => {
      const host = startNodeScript(
        `const session = await createSession({ ...options, agent: "${agent}" })\nconsole.log(session.pid)`,
      )
      const [output] = await once(host.stdout, "data")
      const pid = Number(String(output))
      expect(isRunning(pid)).toBe(true)
      host.kill("SIGKILL")
      await waitForExit(pid)
    },
    15_000,
  )

  test.concurrent.each(["claude", "codex", "opencode", "pi"])(
    "of %s do not keep a finished Node.js script running",
    async agent => {
      const startedAt = performance.now()
      const host = startNodeScript(
        `const { text } = await execute({ ...options, agent: "${agent}", prompt: "DO:SAY bye" })\nconsole.log(text)`,
      )
      const output = host.stdout.setEncoding("utf8").toArray()
      const [exitCode] = await once(host, "exit")
      expect([exitCode, (await output).join("")]).toEqual([0, "answer #1 bye\n"])
      expect(performance.now() - startedAt).toBeLessThan(8_000)
    },
    15_000,
  )
})
