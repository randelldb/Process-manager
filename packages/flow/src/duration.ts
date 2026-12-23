const PATTERN = /^P(?:(\d+)W|(?:(\d+)D)?(?:T(?=\d)(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?)$/

/**
 * Milliseconds in an ISO 8601 duration such as P5D or PT30S, or null when it is not valid.
 * Years and months are refused because their length varies.
 */
export function parseDuration(text: string): number | null {
  const match = PATTERN.exec(text)
  if (!match) return null
  const [weeks, days, hours, minutes, seconds] = match.slice(1).map((part) => Number(part ?? 0)) as
    [number, number, number, number, number]
  const total = ((((weeks * 7 + days) * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000
  return total > 0 && total <= 366 * 24 * 60 * 60 * 1000 ? total : null
}
