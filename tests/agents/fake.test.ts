// Runs the contract with fake agents, which need nothing installed.

import { type AgentName, agents } from "withagent"

import { installFakeAgents } from "../fake-agent/install.ts"

import { describeAgent } from "./contract.ts"

for (const agent of Object.keys(agents) as AgentName[]) {
  describeAgent(agent, async directory => ({
    missingSession: "00000000-0000-4000-8000-000000000000",
    otherModel: "fake/other",
    effort: "low",
    stallTimeoutMs: 1_000,
    options: { env: await installFakeAgents(directory) },
  }))
}
