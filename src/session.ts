import { resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"

import type { AdapterOptions, Connection, Turn, TurnHost, TurnOutcome } from "./adapter.ts"
import { agentLauncher } from "./agent-launcher.ts"
import { agents } from "./agents.ts"
import { AgentError, type AgentErrorDetails, Failure, getErrorMessage } from "./error.ts"
import type { SchemaOutput } from "./schema-output.ts"
import { TEST_AGENTS_VARIABLE } from "./testing/channel.ts"
import { createRemoteLauncher } from "./testing/remote-launcher.ts"
import type {
  AgentEvent,
  AgentName,
  ExecuteOptions,
  PermissionDecision,
  PermissionMode,
  Session,
  SessionOptions,
  SessionState,
  TurnOptions,
  TurnResult,
} from "./types.ts"

const DEFAULT_STARTUP_TIMEOUT_MS = 60_000
/** How long an interrupted agent may take to stop the turn before its process is killed. */
const INTERRUPT_GRACE_MS = 5_000
const STARTUP_TIMEOUT_MESSAGE = "The agent did not start in time."
const MAX_TIMEOUT_MS = 2 ** 31 - 1

/** Starts agents for sessions, which know nothing about processes and protocols. */
export interface AgentLauncher {
  /** Returns the canonical path of a working directory; fails with `invalid_options` when an agent cannot work there. */
  resolveDirectory(path: string): Promise<string>
  /**
   * Starts an agent; the caller owns it and must `stop` it.
   * Must resolve as soon as the agent can be stopped, because no timeout or abort interrupts this call; `connect` waits until the agent is ready.
   * When it rejects, it must have stopped what it started.
   */
  launch(request: LaunchRequest): Promise<RunningAgent>
}

/** Options for launching one agent. */
export interface LaunchRequest {
  agent: AgentName
  options: AdapterOptions
  /** Command to run instead of the one named after the agent. */
  executable: string | undefined
  /** Environment variables to add to those of the current process, or to remove with `undefined`. */
  env: Record<string, string | undefined>
  /** A copy of what the caller passed, for a launcher that records it. */
  sessionOptions: SessionOptions
}

/** An agent that serves one session. */
export interface RunningAgent {
  readonly pid: number
  /** The end of the agent's diagnostic output. */
  readonly stderr: string
  /** Resolves once the agent is gone; the reason is the failure of a turn that was running. */
  readonly exited: Promise<Failure>
  /** Opens the conversation; rejects when the agent refuses it or exits before that. */
  connect(): Promise<Connection>
  /** Called with the session once it is open. */
  onSession?(session: Session): void
  /**
   * Stops the agent with what it started; `requestExit` asks the agent to exit in its own way first.
   * Must not reject: the session also calls it after a failure and after the exit.
   * The first call determines how the agent is stopped, and all calls must wait for the same cleanup.
   */
  stop(requestExit?: () => void): Promise<void>
}

// The first signature of each function requires the schema, so that a schema that can be missing does not promise an answer.

/** Starts an agent and opens a conversation for several turns. Close the session to stop the agent. */
export function createSession<const Schema extends object>(
  options: SessionOptions & { outputSchema: Schema },
): Promise<Session<SchemaOutput<Schema>>>
export function createSession(options: SessionOptions): Promise<Session>
export function createSession(options: SessionOptions): Promise<Session> {
  return openSession(selectLauncher(), options)
}

/** Runs one prompt and stops the agent. */
export function execute<const Schema extends object>(
  options: ExecuteOptions & { outputSchema: Schema },
): Promise<TurnResult<SchemaOutput<Schema>>>
export function execute(options: ExecuteOptions): Promise<TurnResult>
export function execute(options: ExecuteOptions): Promise<TurnResult> {
  return executePrompt(selectLauncher(), options)
}

// contributing/decisions/testing/test-agents-of-a-process.md weighs fake commands against this variable.
/** Lets a test play the agents of an application that runs in a process of its own. */
function selectLauncher(): AgentLauncher {
  const port = process.env[TEST_AGENTS_VARIABLE]
  // Even a wrong value, such as an empty one, comes from a test, which must not start a real agent.
  return port === undefined ? agentLauncher : createRemoteLauncher(port)
}

/** Implements `createSession` for any launcher. */
export async function openSession(
  launcher: AgentLauncher,
  options: SessionOptions,
): Promise<Session> {
  return startSession(launcher, readSessionOptions(options))
}

/** Implements `execute` for any launcher. */
export async function executePrompt(
  launcher: AgentLauncher,
  options: ExecuteOptions,
): Promise<TurnResult> {
  const { prompt, timeoutMs, onEvent } = readOptions(options, ({ prompt, timeoutMs, onEvent }) => ({
    prompt,
    timeoutMs,
    onEvent,
  }))
  const sessionOptions = readSessionOptions(options)
  const { agent, signal } = sessionOptions
  const startedAt = performance.now()
  try {
    checkPrompt(prompt)
    checkTimeout("timeoutMs", timeoutMs)
    checkTimeout("startupTimeoutMs", sessionOptions.startupTimeoutMs)
  } catch (error) {
    throw toAgentError(error, { agent })
  }
  const startupTimeoutMs = Math.min(timeoutMs ?? Infinity, getStartupTimeoutMs(sessionOptions))
  const session = await startSession(launcher, sessionOptions, startupTimeoutMs)
  try {
    const remainingMs =
      timeoutMs === undefined ? undefined : timeoutMs - (performance.now() - startedAt)
    if (remainingMs !== undefined && remainingMs <= 0) {
      throw toAgentError(new Failure("timeout", STARTUP_TIMEOUT_MESSAGE), {
        agent,
        sessionId: session.id,
      })
    }
    return await session.send(prompt, { signal, onEvent, timeoutMs: remainingMs })
  } finally {
    await session.close()
  }
}

/** Reads options with a function and turns what it throws, such as for a failing getter or a missing object, into `invalid_options`. */
function readOptions<Options, Copy>(
  options: Options,
  read: (options: Options) => Copy,
  details: AgentErrorDetails = {},
): Copy {
  try {
    return read(options)
  } catch (error) {
    throw toAgentError(
      new Failure("invalid_options", `Cannot read the options: ${getErrorMessage(error)}`, {
        cause: error,
      }),
      details,
    )
  }
}

type SessionOptionsCopy = { [Name in keyof Required<SessionOptions>]: SessionOptions[Name] }

/**
 * Copies the options, because the caller may change its object while the session opens or runs.
 * Names every option, since a spread would lose those that the object inherits, such as a getter of a class.
 */
function readSessionOptions(options: SessionOptions): SessionOptionsCopy {
  return readOptions(
    options,
    ({
      agent,
      resume,
      cwd,
      model,
      effort,
      permissions,
      onPermissionRequest,
      isolated,
      systemPrompt,
      outputSchema,
      executable,
      env,
      nativeArgs,
      startupTimeoutMs,
      signal,
    }) => ({
      agent,
      resume,
      cwd,
      model,
      effort,
      permissions,
      onPermissionRequest,
      isolated,
      systemPrompt,
      // Fails for functions, which the schema objects of validation libraries have.
      outputSchema: structuredClone(outputSchema),
      executable,
      env: env && { ...env },
      nativeArgs: nativeArgs && [...nativeArgs],
      startupTimeoutMs,
      signal,
    }),
  )
}

/** Applies the default only to `undefined`, so that validation rejects `null`. */
function getStartupTimeoutMs({
  startupTimeoutMs = DEFAULT_STARTUP_TIMEOUT_MS,
}: SessionOptions): number {
  return startupTimeoutMs
}

async function startSession(
  launcher: AgentLauncher,
  options: SessionOptionsCopy,
  startupTimeoutMs = getStartupTimeoutMs(options),
): Promise<AgentSession> {
  const { agent, resume, signal, onPermissionRequest } = options
  let runningAgent: RunningAgent | undefined
  let release: (() => void) | undefined
  try {
    checkTimeout("startupTimeoutMs", startupTimeoutMs)
    const stop = new StopRequest()
    release = stop.listen({
      signal,
      timeoutMs: startupTimeoutMs,
      timeoutMessage: STARTUP_TIMEOUT_MESSAGE,
    })
    const executable = resolveExecutable(options.executable)
    const adapterOptions = await stop.race(resolveOptions(launcher, options))

    // Wait for the launch to finish even after a stop is requested, so that the agent can be stopped.
    runningAgent = await launcher.launch({
      agent,
      options: adapterOptions,
      executable,
      env: options.env ?? {},
      sessionOptions: options,
    })
    if (stop.failure) throw stop.failure

    const connection = await stop.race(runningAgent.connect())
    // Adapters read the ID from a record of the agent without checking it.
    if (typeof connection.sessionId !== "string" || connection.sessionId === "")
      throw new Failure("protocol_error", "The agent did not report a session ID.")
    const settings = {
      permissions: adapterOptions.permissions,
      onPermissionRequest,
      hasOutputSchema: adapterOptions.outputSchema !== undefined,
    }
    const session = new AgentSession(agent, settings, runningAgent, connection)
    runningAgent.onSession?.(session)
    return session
  } catch (error) {
    await runningAgent?.stop()
    throw toAgentError(error, { agent, sessionId: resume, stderr: runningAgent?.stderr })
  } finally {
    release?.()
  }
}

/** What the session itself applies of its options. */
interface SessionSettings {
  permissions: PermissionMode
  onPermissionRequest: SessionOptions["onPermissionRequest"]
  /** Whether the answers are JSON to parse. */
  hasOutputSchema: boolean
}

class AgentSession implements Session {
  readonly agent: AgentName
  readonly id: string
  readonly pid: number
  readonly #settings: SessionSettings
  readonly #runningAgent: RunningAgent
  readonly #connection: Connection
  #turn: StopRequest | undefined
  /** Ends the running turn when the agent exits. */
  #onExit: ((failure: Failure) => void) | undefined
  #isClosed = false

  constructor(
    agent: AgentName,
    settings: SessionSettings,
    runningAgent: RunningAgent,
    connection: Connection,
  ) {
    this.agent = agent
    this.id = connection.sessionId
    this.pid = runningAgent.pid
    this.#settings = settings
    this.#runningAgent = runningAgent
    this.#connection = connection
    // The only listener of the session: one for each turn would keep the results of all turns until the agent exits.
    void runningAgent.exited.then(failure => {
      this.#isClosed = true
      this.#onExit?.(failure)
      return runningAgent.stop()
    })
  }

  get state(): SessionState {
    if (this.#isClosed) return "closed"
    return this.#turn ? "busy" : "idle"
  }

  async send(prompt: string, options: TurnOptions = {}): Promise<TurnResult> {
    const partialText = new PartialText()
    let stop: StopRequest | undefined
    let release: (() => void) | undefined
    try {
      const { signal, timeoutMs, onEvent } = readOptions(
        options,
        ({ signal, timeoutMs, onEvent }) => ({ signal, timeoutMs, onEvent }),
        { agent: this.agent, sessionId: this.id },
      )
      checkPrompt(prompt)
      checkTimeout("timeoutMs", timeoutMs)
      if (this.#isClosed)
        throw new Failure(
          "session_closed",
          "The session is closed. Resume the conversation in a new one.",
        )
      if (this.#turn)
        throw new Failure(
          "session_busy",
          "Another turn is running. Wait for it, or open another session.",
        )
      if (signal?.aborted) throw createAbortFailure(signal)

      stop = new StopRequest()
      this.#turn = stop
      release = stop.listen({
        signal,
        timeoutMs,
        timeoutMessage: "The turn did not complete in time.",
      })
      const host = this.#createHost(onEvent, partialText, stop)
      host.emit({ type: "session", sessionId: this.id })
      if (stop.failure) throw stop.failure
      const outcome = await this.#runTurn(this.#connection.startTurn(prompt, host), stop)
      return {
        agent: this.agent,
        sessionId: outcome.sessionId,
        text: outcome.text,
        output: this.#settings.hasOutputSchema ? parseOutput(outcome.text) : undefined,
        ...(outcome.usage && { usage: outcome.usage }),
        raw: outcome.raw,
      }
    } catch (error) {
      if (isMismatch(error)) await this.close()
      throw toAgentError(error, {
        agent: this.agent,
        sessionId: this.id,
        partialText: partialText.toString(),
        stderr: this.#runningAgent.stderr,
      })
    } finally {
      release?.()
      if (stop && this.#turn === stop) {
        this.#turn = undefined
        this.#onExit = undefined
      }
    }
  }

  async close(): Promise<void> {
    this.#isClosed = true
    const wasBusy = this.#turn !== undefined
    this.#turn?.request(new Failure("session_closed", "The session was closed during the turn."), {
      discardsAnswer: true,
    })
    // A busy agent would first finish its turn, so it gets a signal at once.
    await this.#runningAgent.stop(wasBusy ? undefined : () => this.#connection.requestExit())
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close()
  }

  async #runTurn(turn: Turn, stop: StopRequest): Promise<TurnOutcome & { status: "completed" }> {
    const exited = Promise.withResolvers<never>()
    this.#onExit = failure => {
      // An answer that this call completes settles the race first; an agent that was stopped for a broken protocol has none.
      if (failure.code === "agent_failed") turn.onExit?.()
      exited.reject(failure)
    }
    const outcome = Promise.race([turn.outcome, exited.promise]).then(settled => {
      if (settled.status === "completed" && settled.sessionId !== this.id)
        throw new Failure(
          "session_mismatch",
          `The agent answered in another conversation, '${settled.sessionId}'.`,
        )
      return settled
    })
    // The turn may fail after the session has stopped waiting for it.
    outcome.catch(() => {})

    const early = await Promise.race([outcome, stop.requested])
    if (!(early instanceof Failure)) {
      if (stop.failure && stop.discardsAnswer) throw stop.failure
      if (early.status === "completed") return early
      throw new Failure("agent_failed", "The agent interrupted the turn.")
    }

    if (!this.#isClosed) turn.interrupt()
    const late = await settleWithin(outcome, INTERRUPT_GRACE_MS)
    // The answer is paid for, so a timeout or an abort does not discard it when it wins the race with the interruption.
    if (late.status === "fulfilled" && late.value.status === "completed" && !stop.discardsAnswer)
      return late.value
    if (late.status === "pending" || (late.status === "rejected" && isMismatch(late.reason)))
      await this.close()
    throw early
  }

  #createHost(
    onEvent: TurnOptions["onEvent"],
    partialText: PartialText,
    stop: StopRequest,
  ): TurnHost {
    const { onPermissionRequest, permissions } = this.#settings
    let isBroken = false
    const breakCallback = (name: string, error: unknown) => {
      isBroken = true
      stop.request(
        new Failure("cancelled", `${name} threw an error: ${getErrorMessage(error)}`, {
          cause: error,
        }),
        { discardsAnswer: true },
      )
    }
    const emit = (event: AgentEvent) => {
      if (this.#turn !== stop) return
      if (event.type === "text") partialText.add(event.messageId, event.text)
      if (isBroken) return
      try {
        const returned: unknown = onEvent?.(event)
        // TypeScript accepts an async function here; without a handler, its rejection would end the host process.
        if (returned !== undefined)
          Promise.resolve(returned).catch((error: unknown) => breakCallback("onEvent", error))
      } catch (error) {
        breakCallback("onEvent", error)
      }
    }
    return {
      get isStopping() {
        return stop.failure !== undefined
      },
      emit,
      decide: async (request): Promise<PermissionDecision> => {
        if (permissions === "full") return "allow"
        if (permissions === "native" && onPermissionRequest) {
          try {
            return (await onPermissionRequest({ agent: this.agent, ...request })) === "allow"
              ? "allow"
              : "deny"
          } catch (error) {
            breakCallback("onPermissionRequest", error)
            return "deny"
          }
        }
        emit({
          type: "warning",
          message: `Denied ${request.tool}: ${request.description}`,
          raw: request.raw,
        })
        return "deny"
      },
    }
  }
}

/** Collects the reasons to stop an operation; the first one becomes its error. */
class StopRequest {
  /** Resolves with the first reason. */
  readonly requested: Promise<Failure>
  /** The first reason, as soon as it is there. */
  failure: Failure | undefined
  /** Whether any of the reasons makes an answer that still arrives useless. */
  discardsAnswer = false
  readonly #resolve: (failure: Failure) => void

  constructor() {
    const { promise, resolve } = Promise.withResolvers<Failure>()
    this.requested = promise
    this.#resolve = resolve
  }

  request(failure: Failure, { discardsAnswer = false } = {}): void {
    this.failure ??= failure
    this.discardsAnswer ||= discardsAnswer
    this.#resolve(failure)
  }

  /** Waits for the work until a stop is requested. */
  race<T>(work: Promise<T>): Promise<T> {
    const stopped = this.requested.then(failure => {
      throw failure
    })
    return Promise.race([work, stopped])
  }

  /** Requests a stop on the abort of the signal, even one in the past, or on the timeout, until the returned function is called. */
  listen(options: {
    signal: AbortSignal | undefined
    timeoutMs: number | undefined
    timeoutMessage: string
  }): () => void {
    const { signal, timeoutMs, timeoutMessage } = options
    const onAbort = () => signal && this.request(createAbortFailure(signal))
    if (signal?.aborted) onAbort()
    signal?.addEventListener("abort", onAbort, { once: true })
    const timer =
      timeoutMs === undefined
        ? undefined
        : setTimeout(() => this.request(new Failure("timeout", timeoutMessage)), timeoutMs)
    return () => {
      signal?.removeEventListener("abort", onAbort)
      clearTimeout(timer)
    }
  }
}

/** Text of the turn so far, with its messages separated. */
class PartialText {
  readonly #messages = new Map<string, string>()

  add(messageId: string, text: string): void {
    this.#messages.set(messageId, (this.#messages.get(messageId) ?? "") + text)
  }

  toString(): string {
    return [...this.#messages.values()].join("\n\n")
  }
}

/** Tells that the agent has another conversation open, so the session cannot go on. */
function isMismatch(error: unknown): boolean {
  return error instanceof Failure && error.code === "session_mismatch"
}

async function settleWithin<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<PromiseSettledResult<T> | { status: "pending" }> {
  const controller = new AbortController()
  const result = await Promise.race([
    Promise.allSettled([promise]).then(([settled]) => settled),
    delay(timeoutMs, { status: "pending" as const }, { signal: controller.signal }).catch(() => ({
      status: "pending" as const,
    })),
  ])
  controller.abort()
  return result
}

async function resolveOptions(
  launcher: AgentLauncher,
  options: SessionOptions,
): Promise<AdapterOptions> {
  const { agent, resume, permissions = "native", outputSchema, isolated = false } = options
  if (!Object.hasOwn(agents, agent)) {
    throw new Failure(
      "invalid_options",
      `Unknown agent '${String(agent)}'. Use one of: ${Object.keys(agents).join(", ")}.`,
    )
  }
  if (!["native", "read-only", "full"].includes(permissions)) {
    throw new Failure(
      "invalid_options",
      `Unknown permissions '${String(permissions)}'. Use native, read-only, or full.`,
    )
  }
  // An ID that is empty or looks like an option would make some agents pick another conversation.
  if (resume !== undefined && !/^\w[\w.-]*$/.test(resume)) {
    throw new Failure("invalid_options", "`resume` is not a session ID.")
  }
  if (!agents[agent].permissions.includes(permissions)) {
    throw new Failure(
      "unsupported",
      `Agent '${agent}' cannot enforce '${permissions}' permissions.`,
    )
  }
  if (options.onPermissionRequest && !agents[agent].permissionRequests) {
    throw new Failure(
      "unsupported",
      `Agent '${agent}' never asks for approval, so \`onPermissionRequest\` would not protect anything.`,
    )
  }
  checkIsolation(options)
  if (outputSchema !== undefined) {
    if (typeof outputSchema !== "object" || outputSchema === null || Array.isArray(outputSchema))
      throw new Failure("invalid_options", "`outputSchema` is not a JSON Schema object.")
    if (!agents[agent].outputSchema)
      throw new Failure("unsupported", `Agent '${agent}' cannot enforce \`outputSchema\`.`)
  }
  return {
    cwd: await launcher.resolveDirectory(options.cwd ?? process.cwd()),
    resume,
    model: options.model,
    effort: options.effort,
    permissions,
    hasPermissionHandler: options.onPermissionRequest !== undefined,
    isolated,
    systemPrompt: options.systemPrompt ?? "",
    outputSchema: outputSchema && removeDialect(outputSchema),
    nativeArgs: options.nativeArgs ?? [],
  }
}

/** Rejects options that an isolated session would have to ignore, and those that only it has. */
function checkIsolation(options: SessionOptions): void {
  const { isolated, systemPrompt } = options
  if (isolated !== undefined && typeof isolated !== "boolean")
    throw new Failure("invalid_options", "`isolated` is not a boolean.")
  if (systemPrompt !== undefined) {
    if (typeof systemPrompt !== "string" || systemPrompt.trim() === "")
      throw new Failure("invalid_options", "`systemPrompt` is empty.")
    if (!isolated) throw new Failure("invalid_options", "`systemPrompt` requires `isolated`.")
  }
  if (!isolated) return
  for (const name of ["resume", "permissions", "onPermissionRequest"] as const) {
    if (options[name] !== undefined)
      throw new Failure(
        "invalid_options",
        `\`${name}\` does not apply to an isolated session, which has no tools and saves no conversation.`,
      )
  }
}

/** Removes the dialect, which validation libraries add to the schemas they generate: Claude Code rejects any but its own. */
function removeDialect(schema: object): object {
  const { $schema: _, ...rest } = schema as { $schema?: unknown }
  return rest
}

/** Parses an answer that the agent has given for a schema. */
function parseOutput(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new Failure("invalid_output", "The answer is not JSON.", { cause: error })
  }
}

/** Resolves a path against the current directory, since the system would resolve it against that of the agent; a name stays for the search in `PATH`. */
function resolveExecutable(executable: string | undefined): string | undefined {
  if (executable === undefined) return undefined
  if (typeof executable !== "string" || executable === "")
    throw new Failure("invalid_options", "`executable` is not a command.")
  return executable.includes("/") ? resolve(executable) : executable
}

function checkPrompt(prompt: unknown): void {
  if (typeof prompt !== "string" || prompt.trim() === "")
    throw new Failure("invalid_options", "The prompt is empty.")
}

function checkTimeout(name: string, value: number | undefined): void {
  if (value !== undefined && !(value > 0 && value <= MAX_TIMEOUT_MS)) {
    throw new Failure(
      "invalid_options",
      `\`${name}\` must be a positive number of milliseconds up to ${MAX_TIMEOUT_MS}.`,
    )
  }
}

function createAbortFailure(signal: AbortSignal): Failure {
  return new Failure("cancelled", "The call was cancelled.", { cause: signal.reason })
}

function toAgentError(error: unknown, details: AgentErrorDetails): AgentError {
  if (error instanceof AgentError) return error
  if (!(error instanceof Failure))
    return new AgentError("protocol_error", getErrorMessage(error), { ...details, cause: error })
  return new AgentError(error.code, error.message, {
    ...details,
    exitCode: error.exitCode,
    signal: error.signal,
    ...(error.cause !== undefined && { cause: error.cause }),
  })
}
