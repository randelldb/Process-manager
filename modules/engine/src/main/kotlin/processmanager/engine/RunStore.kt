package processmanager.engine

import processmanager.flow.Effect
import processmanager.flow.Flow
import tools.jackson.databind.JsonNode
import java.time.Duration

/** A run that this worker may work on until its lease ends. */
data class Claim(
    val runId: String,
    /** Goes up with every claim, so that a worker that lost its lease cannot save anything. */
    val fence: Long,
    val flow: Flow,
    val data: RunData,
)

/** The effect is null when the model asked for a tool that it may not use. */
data class ToolCallRecord(val number: Int, val tool: String, val effect: Effect?, val input: JsonNode)

@Suppress("EnumEntryName")
enum class ToolCallStatus { succeeded, failed, refused }

data class ToolCallResult(val status: ToolCallStatus, val output: JsonNode? = null, val error: String? = null)

/** Thrown when another worker or an operator has taken over the run. */
class LeaseLost : RuntimeException("The lease on this run has ended")

/** What the engine needs from the database. Every write throws LeaseLost when the claim is no longer valid. */
interface RunStore {
    val lease: Duration

    /**
     * Claims one run, or the run that has been ready for the longest time when no run is
     * named. Returns null when there is none, or when another worker has it.
     */
    fun claim(runId: String? = null): Claim?

    fun renew(claim: Claim)

    /** Records that an attempt begins, before anything happens outside the database. */
    fun begin(claim: Claim, data: RunData, input: JsonNode?)

    fun beginToolCall(claim: Claim, data: RunData, call: ToolCallRecord)
    fun finishToolCall(claim: Claim, number: Int, result: ToolCallResult)

    /** Saves the result of a step and what comes next in one transaction. */
    fun commit(claim: Claim, change: Change)
}
