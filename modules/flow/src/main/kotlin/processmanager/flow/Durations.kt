package processmanager.flow

import java.time.Duration

private val PATTERN = Regex("""P(?:(\d{1,4})W|(?:(\d{1,4})D)?(?:T(?=\d)(?:(\d{1,6})H)?(?:(\d{1,8})M)?(?:(\d{1,9})S)?)?)""")
private val LONGEST = Duration.ofDays(366)

/**
 * Reads an ISO 8601 duration such as P5D or PT30S, or returns null when it is not valid.
 * Years and months are refused because their length varies.
 */
fun parseDuration(text: String): Duration? {
    val (weeks, days, hours, minutes, seconds) =
        PATTERN.matchEntire(text)?.groupValues?.drop(1)?.map { it.ifEmpty { "0" }.toLong() } ?: return null
    val total = Duration.ofDays(weeks * 7 + days).plusHours(hours).plusMinutes(minutes).plusSeconds(seconds)
    return total.takeIf { it.isPositive && it <= LONGEST }
}
