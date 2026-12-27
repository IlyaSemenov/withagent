const unitMs = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 }

/** The longest duration that a timer supports, almost 25 days. */
export const MAX_DURATION_MS = 2 ** 31 - 1

/** Parses a duration such as `90s` or `1.5h` to milliseconds; the unit is required, because a bare number is ambiguous. */
export function parseDuration(value: string): number | undefined {
  const [, amount, unit] = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(value) ?? []
  const duration = Number(amount) * unitMs[unit as keyof typeof unitMs]
  return duration > 0 ? duration : undefined
}
