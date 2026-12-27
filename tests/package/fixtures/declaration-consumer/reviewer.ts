// Uses the modules of the consumer through their emitted declarations; each checked call stays on one line, where every version of TypeScript reports its error.

import { capabilities, openReviewer, review } from "../declarations/reviewer.js"

const canAsk: boolean = capabilities.permissionRequests
void canAsk

export async function run() {
  await using session = await openReviewer(".")
  const { text } = await session.send("Continue.", {
    timeoutMs: 1_000,
    onEvent: event => event.type === "text" && event.messageId,
  })
  const { usage } = await review(".")
  return [text, usage?.inputTokens]
}

// @ts-expect-error The directory is a string.
void openReviewer(1)
