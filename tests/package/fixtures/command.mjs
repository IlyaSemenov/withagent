// Runs the command of the installed package.

import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"

import packageJson from "withagent/package.json" with { type: "json" }

const command = fileURLToPath(
  new URL(packageJson.bin.withagent, import.meta.resolve("withagent/package.json")),
)
console.log(
  execFileSync(command, ["--version"], { encoding: "utf8" }).trim() === packageJson.version,
)
