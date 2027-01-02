// Uses the modules of the consumer through their emitted declarations; each checked call stays on one line, where every version of TypeScript reports its error.

import { capabilities, openClassifier, openReviewer, review } from "../declarations/reviewer.js"

const canAsk: boolean = capabilities.permissionRequests
void canAsk

export async function run() {
  await using session = await openReviewer(".")
  const { text } = await session.send("Continue.", {
    timeoutMs: 1_000,
    onEvent: event => event.type === "text" && event.messageId,
  })
  const { usage } = await review(".")
  await using classifier = await openClassifier()
  const { output } = await classifier.send("I was charged twice.")
  const topic: "billing" | "bug" = output.topic
  return [text, usage?.inputTokens, topic]
}

// @ts-expect-error The directory is a string.
void openReviewer(1)
