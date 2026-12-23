package processmanager.engine

import processmanager.flow.*
import tools.jackson.databind.JsonNode
import tools.jackson.databind.node.ObjectNode
import java.time.Clock
import java.time.Duration
import java.time.Instant
import java.time.ZoneOffset

/** Everything that must hold before a flow can be published: it is valid, and its own tests pass. */
fun checkFlow(files: FlowFiles, catalog: Catalog): Validation {
    val validation = validateFlow(files, catalog)
    if (validation !is Validation.Valid) return validation
    val problems = validation.flow.tests.mapNotNull { test ->
        runFlowTest(validation.flow, test)?.let { Problem("test \"${test.name}\"", it) }
    }
    return if (problems.isEmpty()) validation else Validation.Invalid(problems)
}

private val START: Instant = Instant.parse("2026-01-01T09:00:00Z")

private class TestFailure(message: String) : RuntimeException(message)

/** Runs one test of a flow in memory. No action is carried out. Returns what went wrong, or null. */
fun runFlowTest(flow: Flow, test: FlowTest): String? = try {
    FlowTestRun(flow, test).run()
    null
} catch (failure: TestFailure) {
    failure.message
}

private class FlowTestRun(private val flow: Flow, private val test: FlowTest) {
    private val store = OneRunStore(flow, RunData.start(flow, "test", 1, START, trigger()))
    private val engine = Engine(store, stubPorts(), Clock.fixed(START, ZoneOffset.UTC))

    fun run() {
        val events = ArrayDeque(test.events)
        while (true) {
            when (engine.advance()) {
                RunState.queued -> continue
                RunState.waiting -> {
                    val at = store.data.cursor.step
                    val event = events.removeFirstOrNull() ?: fail("The run waits at \"$at\", but the test has no event left")
                    store.save(apply(event) { fail("At \"$at\": $it") })
                }
                else -> break
            }
        }
        val change = store.last!!
        val path = store.path
        if (events.isNotEmpty()) fail("The run stopped at \"${path.last()}\" with ${events.size} unused event(s)")
        if (path != test.expect.path) {
            fail("Expected the path ${test.expect.path.joinToString(" > ")}, but it was ${path.joinToString(" > ")}" +
                change.attention?.let { " ($it)" }.orEmpty())
        }
        val expected = describe(test.expect.outcome)
        val actual = describe(change.outcome)
        if (expected != actual) fail("Expected $expected, but it was $actual" + change.attention?.let { ": $it" }.orEmpty())
    }

    private fun describe(outcome: String?) = if (outcome != null) "outcome $outcome" else "attention of a person"
    private fun fail(message: String): Nothing = throw TestFailure(message)

    private fun trigger(): TriggerData {
        if (flow.definition.trigger is ManualTrigger) {
            return TriggerData(input = test.input ?: fail("The test needs an input, because the flow is started by hand"))
        }
        val mail = test.email ?: fail("The test needs an email, because an email starts the flow")
        return TriggerData(email = Email("<test@example.com>", mail.from, listOf("inbox@example.com"),
            mail.subject, mail.text, START.toString()).normalized())
    }

    private fun apply(event: FlowTest.Event, refuse: (String) -> Nothing): Change {
        val data = store.data
        val wait = store.last!!.wait!!
        val target = wait.target
        val (reply, choice, payload) = event
        return when {
            event.timeout -> if (wait.deadline != null) resumeAfterTimeout(flow, data) else refuse("this step has no timeout")
            reply != null -> {
                if (target !is WaitFor.EmailReply) refuse("the step does not wait for a reply")
                val email = data.trigger.email!!.copy(text = reply, messageId = "<reply-${data.replies.size + 1}@example.com>")
                resumeWithAnswer(flow, data, jsonOf(email), email)
            }
            choice != null -> {
                if (target !is WaitFor.Approval) refuse("the step does not wait for a decision")
                if (choice !in target.options) refuse("\"$choice\" is not an option")
                resumeWithAnswer(flow, data, decisionOutput(choice, "test", "", START))
            }
            else -> {
                val schema = (flow.step(data.cursor.step) as? WaitStep)?.outputSchema ?: refuse("the step does not wait for an event")
                val value = payload ?: jsonOf(null)
                schemaProblem(flow.files.getValue(schema), value)?.let { refuse("the event does not match its schema: $it") }
                resumeWithAnswer(flow, data, value)
            }
        }
    }

    private fun <T> answer(answers: Map<String, List<T>>, context: CallContext): T =
        answers[context.step]?.getOrNull(context.visit - 1)
            ?: throw NotPerformed("The test has no answer for visit ${context.visit} of \"${context.step}\"")

    private fun stubPorts() = Ports(
        model = { request, context ->
            val stub = answer(test.model, context)
            fun calls(calls: List<ToolCall>) = ModelReply.Calls("test/stub", 0, calls)
            val reason = stub.noSkill
            when {
                reason != null -> calls(listOf(ToolCall("1", NO_SKILL_FITS, jsonObject("reason" to reason))))
                stub.openSkills.isNotEmpty() && request.transcript.isEmpty() -> calls(stub.openSkills.mapIndexed { index, name ->
                    ToolCall("$index", OPEN_SKILL, jsonObject("name" to name))
                })
                else -> ModelReply.Output("test/stub", 0, stub.output ?: jsonOf(null))
            }
        },
        scripts = { _, context -> answer(test.scripts, context) },
        mail = object : MailSender {
            override fun reply(mail: OutgoingReply, context: CallContext) = "<${context.key}@example.com>"
        },
        actions = object : ActionCaller {
            override fun call(action: String, input: ObjectNode, context: CallContext) = answer(test.actions, context)
        },
        tools = { tool, _, _ -> throw NotPerformed("A flow test does not call $tool") },
    )
}

/** Keeps a single run in memory. */
private class OneRunStore(private val flow: Flow, var data: RunData) : RunStore {
    override val lease: Duration = Duration.ofMinutes(1)
    val path = mutableListOf<String>()
    var last: Change? = null

    fun save(change: Change) {
        data = change.data
        last = change
    }

    override fun claim(runId: String?) = Claim(data.id, 1, flow, data)
    override fun begin(claim: Claim, data: RunData, input: JsonNode?) {
        if (data.cursor.attempt == 1) path += data.cursor.step
    }
    override fun commit(claim: Claim, change: Change) = save(change)
    override fun renew(claim: Claim) = Unit
    override fun beginToolCall(claim: Claim, data: RunData, call: ToolCallRecord) = Unit
    override fun finishToolCall(claim: Claim, number: Int, result: ToolCallResult) = Unit
}
