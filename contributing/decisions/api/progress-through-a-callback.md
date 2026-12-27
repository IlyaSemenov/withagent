# Progress through a callback

Most callers need only the final answer, and some also show the progress.
`send` returns a promise of the result, and `onEvent` receives the progress:

```ts
const { text } = await session.send(prompt, { onEvent: showProgress })
```

The alternatives:

- An async iterable, `for await (const event of session.stream(prompt))`, reads well and lets the consumer slow the producer down.
  But the result would need a second way out, such as a last event or a separate promise, leaving the loop would have to mean either cancelling or ignoring the turn, and an agent cannot be slowed down, so the events would be buffered.
- An event emitter would let several listeners subscribe.
  But events before the subscription would be lost, and a listener would have to tell the turns apart.

A caller can build an iterable on top of the callback.
