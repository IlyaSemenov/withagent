import { randomUUID } from "node:crypto"

import {
  type Conversation,
  isOldVersion,
  loadConversation,
  playTurn,
  readMessages,
  resolveSchema,
  saveConversation,
  writeMessage,
} from "./conversation.ts"

const tokens = { totalTokens: 17, inputTokens: 10, outputTokens: 7 }

type Sandbox = { type: "dangerFullAccess" } | { type: "readOnly" | "workspaceWrite" }

/** Exits when a server of the configuration would run outside the sandbox. */
function checkServers(params: any): void {
  if (params.sandbox === "read-only" && params.config?.mcp_servers?.tools?.enabled !== false)
    process.exit(4)
}

/** Acts as `codex app-server`. */
export function runCodex(): void {
  let thread: Conversation
  let turnId = ""
  let requests = 0
  let allowsExperiments = false
  const modelProvider = process.env.FAKE_PROVIDER ?? "openai"
  const configuredReviewer = process.env.FAKE_REVIEWER ?? "user"
  let abort: AbortController | undefined
  const approvals = new Map<string, (isAllowed: boolean) => void>()

  const notify = (method: string, params: object) =>
    writeMessage({ method, params: { threadId: thread.id, turnId, ...params } })
  const reportUsage = () => {
    // A subagent can reach the same total.
    const total = { ...tokens, totalTokens: tokens.totalTokens * requests }
    writeMessage({
      method: "thread/tokenUsage/updated",
      params: { threadId: "subagent", turnId: "other", tokenUsage: { total, last: tokens } },
    })
    notify("thread/tokenUsage/updated", {
      tokenUsage: {
        total: { ...tokens, totalTokens: tokens.totalTokens * requests },
        last: tokens,
      },
    })
  }

  async function runTurn(prompt: string, sandbox: Sandbox): Promise<void> {
    abort = new AbortController()
    const itemId = (number: number) => `${turnId}-${number}`
    const callId = `call-${turnId}`
    // Another thread of a subagent reports its own work.
    writeMessage({
      method: "item/agentMessage/delta",
      params: { threadId: "subagent", turnId: "other", itemId: "other", delta: "noise" },
    })
    const end = await playTurn(thread, prompt, {
      signal: abort.signal,
      onText: (number, delta) =>
        notify("item/agentMessage/delta", { itemId: itemId(number), delta }),
      async onToolStart(command) {
        requests += 1
        reportUsage()
        notify("item/started", {
          item: {
            type: "commandExecution",
            id: callId,
            command,
            cwd: thread.cwd,
            status: "inProgress",
          },
        })
        if (sandbox.type === "readOnly") return "sandbox"
        if (sandbox.type === "dangerFullAccess" || thread.reviewer === "auto_review") return "allow"
        const approval = Promise.withResolvers<boolean>()
        approvals.set(callId, approval.resolve)
        writeMessage({
          id: callId,
          method: "item/commandExecution/requestApproval",
          params: { threadId: thread.id, turnId, command },
        })
        return (await approval.promise) ? "allow" : "deny"
      },
      onRetry: () =>
        notify("error", { error: { message: "Reconnecting... 1/5" }, willRetry: true }),
      onToolEnd(output, isError) {
        const status = isError ? "declined" : "completed"
        notify("item/completed", {
          item: {
            type: "commandExecution",
            id: callId,
            status,
            aggregatedOutput: output,
            exitCode: isError ? null : 0,
          },
        })
      },
    })
    if (end.status === "completed") {
      end.messages.forEach((text, number) => {
        const phase = number === end.messages.length - 1 ? "final_answer" : "commentary"
        notify("item/completed", {
          item: { type: "agentMessage", id: itemId(number), text, phase },
        })
      })
      requests += 1
    }
    reportUsage()
    const statuses = { completed: "completed", interrupted: "interrupted", unauthorized: "failed" }
    const error = {
      message: "unexpected status 401 Unauthorized",
      codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } },
    }
    const isFailed = end.status === "unauthorized"
    notify("turn/completed", {
      turn: { id: turnId, status: statuses[end.status], error: isFailed ? error : null },
    })
  }

  readMessages(message => {
    const { id, method, params, result } = message
    const respond = (value: object) => writeMessage({ id, result: value })
    switch (method) {
      case undefined:
        approvals.get(id)?.(result.decision === "accept")
        break
      case "initialize":
        allowsExperiments = params.capabilities?.experimentalApi === true
        respond({ userAgent: "fake" })
        break
      case "config/read":
        respond({ config: { mcp_servers: { tools: { command: "tools" } } } })
        break
      case "thread/start": {
        checkServers(params)
        // Without the right options, the real agent refuses the isolation.
        const isIsolated =
          !isOldVersion &&
          allowsExperiments &&
          params.isolatedDynamicTools === true &&
          params.ephemeral === true &&
          params.environments?.length === 0 &&
          params.developerInstructions === ""
        const reviewer = params.approvalsReviewer ?? configuredReviewer
        const opened = {
          id: randomUUID(),
          cwd: params.cwd,
          turns: 0,
          model: params.model,
          hasFullAccess: params.sandbox === "danger-full-access",
          reviewer,
          isolatedPrompt: isIsolated ? params.baseInstructions : undefined,
        }
        if (!params.ephemeral || isIsolated) thread = opened
        respond({
          ...(isIsolated && { isolatedDynamicTools: true }),
          thread: { id: opened.id },
          modelProvider,
          approvalPolicy: "on-request",
          sandbox: { type: "workspaceWrite" },
          approvalsReviewer: reviewer,
        })
        break
      }
      case "thread/resume": {
        const saved = loadConversation(params.threadId)
        if (!saved) {
          writeMessage({
            id,
            error: { code: -32600, message: `no rollout found for thread id ${params.threadId}` },
          })
          break
        }
        checkServers(params)
        thread = saved
        requests = saved.turns
        respond({ thread: { id: saved.id }, modelProvider })
        reportUsage()
        break
      }
      case "turn/start": {
        // A thread keeps its permissions until a turn overrides them.
        const inherited: Sandbox = {
          type: thread.hasFullAccess ? "dangerFullAccess" : "workspaceWrite",
        }
        const sandbox: Sandbox = params.sandboxPolicy ?? inherited
        thread.hasFullAccess = sandbox.type === "dangerFullAccess"
        thread.effort = params.effort
        thread.reviewer = params.approvalsReviewer ?? thread.reviewer
        saveConversation(thread)
        turnId = randomUUID()
        // Another turn of the thread, and an early notification of this one.
        notify("turn/started", { turnId: "foreign", turn: { id: "foreign" } })
        notify("turn/started", { turn: { id: turnId } })
        notify("turn/completed", {
          turnId: "foreign",
          turn: { id: "foreign", status: "completed" },
        })
        if (params.input[0].text === "DO:MALFORMED") {
          respond({ turn: {} })
          break
        }
        const prompt = resolveSchema(params.input[0].text, params.outputSchema)
        // The start of the answer comes before the reply.
        void runTurn(prompt, sandbox)
        respond({ turn: { id: turnId } })
        break
      }
      case "turn/interrupt":
        respond({})
        if (params.turnId === turnId) abort?.abort()
    }
  })
}
