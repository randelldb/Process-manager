package processmanager.engine

import com.fasterxml.jackson.annotation.JsonInclude
import processmanager.flow.*
import tools.jackson.databind.JsonNode
import tools.jackson.databind.PropertyNamingStrategies.SnakeCaseStrategy
import tools.jackson.databind.annotation.JsonNaming
import tools.jackson.databind.node.ObjectNode
import java.time.Instant

/** An email as a flow sees it, through $.trigger.email and $.replies. */
@JsonNaming(SnakeCaseStrategy::class)
data class Email(
    val messageId: String,
    val from: String,
    val to: List<String>,
    val subject: String,
    val text: String,
    val receivedAt: String,
) {
    /** The same email, fit for the database and with a sender address that can be compared. */
    fun normalized() = Email(messageId.cleaned(), normalizeAddress(from), to.map { it.cleaned() },
        subject.cleaned(), text.cleaned(), receivedAt)
}

fun normalizeAddress(address: String): String = address.cleaned().trim().lowercase()

/** What started a run. Exactly one of the two is given. */
@JsonInclude(JsonInclude.Include.NON_NULL)
data class TriggerData(val email: Email? = null, val input: JsonNode? = null)

@Suppress("EnumEntryName")
enum class RunState { queued, running, waiting, needs_attention, completed, cancelled }

/** Where a run is. An attempt of 0 means that this visit to the step has not begun. */
data class Cursor(
    val step: String,
    val visit: Int,
    val attempt: Int = 0,
    /** An attempt began and its result is not known. After a restart this means it was interrupted. */
    val started: Boolean = false,
    /** A write tool was called during this visit. */
    val wrote: Boolean = false,
    /** How often this visit was repeated without a person asking for it. */
    val repeats: Int = 0,
    /** An operator asked for the next attempt, and so accepts that it may repeat an action. */
    val retryApproved: Boolean = false,
)

/** Used since the start, or since an operator last continued the run. */
data class Used(val visits: Int = 0, val tokens: Long = 0)

/** Everything a run remembers. It starts empty and is saved together with every step. */
data class RunData(
    val id: String,
    val flow: String,
    val version: Int,
    val startedAt: String,
    val trigger: TriggerData,
    val replies: List<Email> = emptyList(),
    val outputs: Map<String, JsonNode> = emptyMap(),
    val visits: Map<String, Int> = emptyMap(),
    val used: Used = Used(),
    val cursor: Cursor,
) {
    /** The same for every attempt of one visit, so that a receiving system can recognise a repeat. */
    fun stepKey(): String = "$id/${cursor.step}/${cursor.visit}"

    fun moveTo(step: String): RunData = copy(cursor = Cursor(step, (visits[step] ?: 0) + 1))

    fun scope(): Scope = Scope(
        roots = mapOf(
            "trigger" to jsonOf(trigger),
            "run" to jsonObject("id" to id, "flow" to flow, "version" to version, "started_at" to startedAt),
            "replies" to jsonOf(replies),
        ),
        outputs = outputs,
        visits = visits,
    )

    fun resolve(input: ObjectNode): ObjectNode = resolveValue(input, scope()) as ObjectNode

    companion object {
        fun start(flow: Flow, id: String, version: Int, startedAt: Instant, trigger: TriggerData) = RunData(
            id = id,
            flow = flow.definition.key,
            version = version,
            startedAt = startedAt.toString(),
            trigger = trigger,
            cursor = Cursor(flow.definition.start, 1),
        )
    }
}

sealed interface WaitFor {
    data class EmailReply(val sender: String) : WaitFor
    data class ConnectionEvent(val connection: String, val correlation: String) : WaitFor
    data class Approval(val assignees: List<String>, val show: JsonNode, val options: List<String>) : WaitFor
}

data class Wait(val target: WaitFor, val deadline: Instant?)

/** What the engine asks the store to save, in one transaction. */
data class Change(
    val data: RunData,
    val state: RunState,
    val outcome: String? = null,
    /** Why a person must look at this run. */
    val attention: String? = null,
    /** For a queued run: how long to wait before the next attempt. */
    val delaySeconds: Long = 0,
    val wait: Wait? = null,
    /** The result of the step attempt that began earlier, if one did. */
    val finish: StepFinish? = null,
)

@Suppress("EnumEntryName")
enum class FinishStatus { succeeded, waiting, failed }

data class StepFinish(
    val status: FinishStatus,
    val output: JsonNode? = null,
    val error: String? = null,
    val report: StepReport = StepReport(),
)

/** What an operator can see about a step, besides its input and output. */
data class StepReport(
    val model: String? = null,
    val tokens: Long? = null,
    val skills: List<String>? = null,
    val sentEmail: SentEmail? = null,
)

data class SentEmail(val key: String, val to: String, val subject: String, val body: String, val messageId: String)

/** Continues a waiting run with the answer it was waiting for. */
fun resumeWithAnswer(flow: Flow, data: RunData, output: JsonNode, reply: Email? = null): Change {
    val exit = flow.step(data.cursor.step).exits().first { it.givesOutput }
    val next = data.copy(outputs = data.outputs + (data.cursor.step to output), replies = data.replies + listOfNotNull(reply))
    return Change(next.moveTo(exit.to), RunState.queued, finish = StepFinish(FinishStatus.succeeded, output))
}

/** Continues a waiting run whose deadline has passed. */
fun resumeAfterTimeout(flow: Flow, data: RunData): Change {
    val exit = flow.step(data.cursor.step).exits().first { it.field == "on_timeout" }
    return Change(data.moveTo(exit.to), RunState.queued,
        finish = StepFinish(FinishStatus.failed, error = "No answer arrived in time"))
}

class NotPossible(message: String) : RuntimeException(message)

/** An operator repeats the step where the run stopped. */
fun retryStep(flow: Flow, data: RunData): Change {
    if (flow.step(data.cursor.step) is HandoffStep) {
        throw NotPossible("This run was handed to a person on purpose. Continue it at another step or cancel it")
    }
    val cursor = data.cursor.copy(started = false, wrote = false, repeats = 0, retryApproved = true)
    return Change(data.copy(used = Used(), cursor = cursor), RunState.queued)
}

/** An operator continues the run at a step of their choice. */
fun continueAt(flow: Flow, data: RunData, step: String): Change {
    if (step !in flow.definition.steps) throw NotPossible("This flow has no step \"$step\"")
    return Change(data.moveTo(step).copy(used = Used()), RunState.queued)
}

/** The output of an approval step. */
fun decisionOutput(choice: String, by: String, comment: String, at: Instant): JsonNode =
    jsonObject("choice" to choice, "decided_by" to by, "comment" to comment, "decided_at" to at.toString())
