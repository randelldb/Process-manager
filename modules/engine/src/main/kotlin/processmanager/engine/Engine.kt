package processmanager.engine

import processmanager.flow.*
import tools.jackson.databind.JsonNode
import tools.jackson.databind.node.ObjectNode
import java.time.Clock
import java.time.Duration

/** How often a step may be repeated before a person must look at it. */
private const val MAX_REPEATS = 3

private const val UNCERTAIN = "It is not certain whether this action happened"

/** What one attempt of a step leads to. */
private sealed interface Result {
    data class Next(val to: String, val output: JsonNode? = null, val note: String? = null) : Result
    data class Waiting(val wait: Wait) : Result
    data class End(val outcome: String) : Result
    data class Handoff(val reason: String) : Result
    data class Failed(val error: String, val repeatable: Boolean) : Result
}

private data class Attempt(val result: Result, val report: StepReport = StepReport())

/** Runs flows step by step. It decides what comes next, and leaves saving to the store and calls to the ports. */
class Engine(private val store: RunStore, private val ports: Ports, private val clock: Clock = Clock.systemUTC()) {

    /**
     * Claims a run and works on it until it waits, stops or ends. Without a run id it takes
     * the next run that is ready. Returns null when there was nothing to do or the run was taken over.
     */
    fun advance(runId: String? = null): RunState? {
        val claim = store.claim(runId) ?: return null
        Lease(store, claim).use { lease ->
            try {
                var data = claim.data
                while (true) {
                    val change = runStep(claim, data, lease)
                    store.commit(claim, change)
                    if (change.state != RunState.running) return change.state
                    data = change.data
                }
            } catch (_: LeaseLost) {
                return null
            }
        }
    }

    private fun runStep(claim: Claim, before: RunData, lease: Lease): Change {
        val flow = claim.flow
        val step = flow.step(before.cursor.step)
        var cursor = before.cursor
        var data = before
        if (cursor.started) {
            whyNotRepeat(step, cursor)?.let { return stopForPerson(data, it, StepFinish(FinishStatus.failed, error = it)) }
            cursor = cursor.copy(repeats = cursor.repeats + 1)
        } else if (cursor.attempt == 0) {
            if (data.used.visits >= flow.definition.limits.maxStepVisits) {
                return stopForPerson(data, "This run has visited more steps than its flow allows")
            }
            data = data.copy(
                used = data.used.copy(visits = data.used.visits + 1),
                visits = data.visits + (cursor.step to cursor.visit),
                outputs = data.outputs - cursor.step,
            )
        }
        val approved = cursor.retryApproved
        data = data.copy(cursor = cursor.copy(started = true, attempt = cursor.attempt + 1, retryApproved = false))

        val input = try {
            prepareInput(flow, step, data)
        } catch (error: RuntimeException) {
            store.begin(claim, data, null)
            return stopForPerson(data, error.text, StepFinish(FinishStatus.failed, error = error.text))
        }
        store.begin(claim, data, input)

        val context = CallContext(data.cursor.step, data.cursor.visit, data.stepKey())
        val attempt = when (step) {
            is AgentStep -> {
                val agent = Agent(flow, step, input, ports, context, lease,
                    tokensLeft = flow.definition.limits.maxModelTokens - data.used.tokens,
                    onToolCall = { call ->
                        if (call.effect == Effect.write) data = data.copy(cursor = data.cursor.copy(wrote = true))
                        store.beginToolCall(claim, data, call)
                    },
                    onToolResult = { number, result -> store.finishToolCall(claim, number, result) },
                )
                val result = when (val answer = agent.run()) {
                    is AgentResult.Output -> Result.Next(step.next, answer.output)
                    is AgentResult.NoSkill -> Result.Next(step.onNoSkill!!, note = "No skill fits: ${answer.reason}")
                    is AgentResult.Failed -> Result.Failed(answer.error, answer.repeatable)
                }
                data = data.copy(used = data.used.copy(tokens = data.used.tokens + agent.tokens))
                Attempt(result, agent.report)
            }
            is ScriptStep -> Attempt(runScript(flow, step, input, context, lease))
            is ActionStep -> ActionAttempt(flow, step, input, context, lease).run(repeated = data.cursor.attempt > 1, approved)
            is BranchStep -> Attempt(branch(step, data))
            is ApprovalStep -> Attempt(Result.Waiting(
                Wait(WaitFor.Approval(step.assignees, input, step.options), step.timeout?.let(::deadlineAfter))))
            is WaitStep -> {
                val target = when (step.`for`) {
                    WaitKind.email_reply -> WaitFor.EmailReply(triggerEmail(data).from)
                    WaitKind.connection_event -> WaitFor.ConnectionEvent(step.connection!!, input.get("correlation").stringValue())
                }
                Attempt(Result.Waiting(Wait(target, deadlineAfter(step.timeout))))
            }
            is HandoffStep -> Attempt(Result.Handoff(step.reason))
            is EndStep -> Attempt(Result.End(step.outcome))
        }
        lease.check()
        return toChange(data, attempt)
    }

    /** Decides whether a step that was interrupted by a restart may run again. */
    private fun whyNotRepeat(step: Step, cursor: Cursor): String? = when {
        cursor.repeats >= MAX_REPEATS -> "This step was interrupted too often"
        step is AgentStep && cursor.wrote -> "The model step was interrupted after it had made a change in another system"
        step is ScriptStep && !step.retrySafe -> "The script was interrupted, and it is not certain what it did"
        else -> null
    }

    private fun prepareInput(flow: Flow, step: Step, data: RunData): ObjectNode = when (step) {
        is AgentStep -> data.resolve(step.input)
        is ScriptStep -> data.resolve(step.input)
        is ApprovalStep -> data.resolve(step.show)
        is ActionStep -> if (step.isEmailReply) prepareEmail(flow, step, data) else data.resolve(step.input)
        is WaitStep -> if (step.correlation == null) jsonObject() else {
            val value = resolveValue(jsonOf(step.correlation), data.scope())
            require(value.isString || value.isNumber) { "\"${step.correlation}\" has no value to recognise the event by" }
            jsonObject("correlation" to value.asString())
        }
        is BranchStep, is HandoffStep, is EndStep -> jsonObject()
    }

    /** The address and the subject come from the original email, never from a step. */
    private fun prepareEmail(flow: Flow, step: ActionStep, data: RunData): ObjectNode {
        val email = triggerEmail(data)
        val values = data.resolve(step.input)
        val template = flow.files.getValue(values.remove("template").stringValue())
        val subject = email.subject.replace(Regex("[\\r\\n]+"), " ").trim()
        return jsonObject(
            "to" to email.from,
            "subject" to if (subject.startsWith("re:", ignoreCase = true)) subject else "Re: $subject",
            "body" to renderTemplate(template, values),
            "in_reply_to" to (data.replies.lastOrNull() ?: email).messageId,
        )
    }

    private fun branch(step: BranchStep, data: RunData): Result = try {
        val scope = data.scope()
        Result.Next(step.`when`.firstOrNull { it.`if`.isTrue(scope) }?.next ?: step.`else`)
    } catch (error: RuntimeException) {
        Result.Failed(error.text, repeatable = false)
    }

    private fun runScript(flow: Flow, step: ScriptStep, input: ObjectNode, context: CallContext, lease: Lease): Result = try {
        val output = lease.call(parseDuration(step.timeout)!!) {
            ports.scripts.run(ScriptCall(step.run, flow.files, input, step.secrets, step.network), context)
        }
        checkedOutput(flow, step.outputSchema, output, step.next)
    } catch (error: Exception) {
        Result.Failed(error.unlessStopped().text, step.retrySafe)
    }

    private inner class ActionAttempt(
        private val flow: Flow, private val step: ActionStep, private val input: ObjectNode,
        private val context: CallContext, private val lease: Lease,
    ) {
        private val limit = parseDuration(step.timeout)!!

        fun run(repeated: Boolean, approved: Boolean): Attempt {
            if (repeated) {
                when (val earlier = lookup()) {
                    is Lookup.Done -> return succeed(earlier.result)
                    Lookup.Unknown -> if (!step.retrySafe && !approved) return Attempt(Result.Failed(UNCERTAIN, repeatable = false))
                    Lookup.NotDone -> Unit
                }
            }
            return try {
                succeed(lease.call(limit, ::perform))
            } catch (error: NotPerformed) {
                Attempt(Result.Failed(error.text, step.retrySafe))
            } catch (error: Exception) {
                error.unlessStopped()
                val afterwards = lookup()
                if (afterwards is Lookup.Done) succeed(afterwards.result)
                else Attempt(Result.Failed("$UNCERTAIN: ${error.text}", step.retrySafe))
            }
        }

        private fun perform(): JsonNode =
            if (step.isEmailReply) emailOutput(ports.mail.reply(
                OutgoingReply(text("to"), text("subject"), text("body"), text("in_reply_to")), context))
            else ports.actions.call(step.action, input, context)

        private fun lookup(): Lookup<JsonNode> = try {
            lease.call(limit) {
                if (!step.isEmailReply) ports.actions.lookup(step.action, context)
                else when (val found = ports.mail.lookup(context)) {
                    is Lookup.Done -> Lookup.Done(emailOutput(found.result))
                    Lookup.NotDone -> Lookup.NotDone
                    Lookup.Unknown -> Lookup.Unknown
                }
            }
        } catch (error: Exception) {
            error.unlessStopped()
            Lookup.Unknown
        }

        private fun succeed(output: JsonNode): Attempt {
            val sent = if (!step.isEmailReply) null
            else SentEmail(context.key, text("to"), text("subject"), text("body"), output.get("message_id").stringValue())
            return Attempt(checkedOutput(flow, step.outputSchema, output, step.next), StepReport(sentEmail = sent))
        }

        private fun emailOutput(messageId: String): JsonNode = jsonObject("message_id" to messageId)
        private fun text(field: String): String = input.get(field).stringValue()
    }

    private fun checkedOutput(flow: Flow, schema: String?, value: JsonNode, next: String): Result {
        val output = value.cleaned()
        val problem = schema?.let { schemaProblem(flow.files.getValue(it), output) }
        return if (problem == null) Result.Next(next, output)
        else Result.Failed("The result does not match $schema: $problem", repeatable = false)
    }

    private fun toChange(data: RunData, attempt: Attempt): Change {
        val report = attempt.report
        val stopped = data.copy(cursor = data.cursor.copy(started = false))
        return when (val result = attempt.result) {
            is Result.Next -> {
                val outputs = if (result.output == null) data.outputs else data.outputs + (data.cursor.step to result.output)
                Change(data.copy(outputs = outputs).moveTo(result.to), RunState.running,
                    finish = StepFinish(FinishStatus.succeeded, result.output, result.note, report))
            }
            is Result.Waiting -> Change(stopped, RunState.waiting, wait = result.wait,
                finish = StepFinish(FinishStatus.waiting, report = report))
            is Result.End -> Change(stopped, RunState.completed, outcome = result.outcome,
                finish = StepFinish(FinishStatus.succeeded, report = report))
            is Result.Handoff -> stopForPerson(data, result.reason, StepFinish(FinishStatus.succeeded, report = report))
            is Result.Failed -> {
                val finish = StepFinish(FinishStatus.failed, error = result.error, report = report)
                val repeats = data.cursor.repeats + 1
                if (!result.repeatable || repeats > MAX_REPEATS) stopForPerson(data, result.error, finish)
                else Change(stopped.copy(cursor = stopped.cursor.copy(repeats = repeats)), RunState.queued,
                    delaySeconds = 1L shl repeats, finish = finish)
            }
        }
    }

    private fun stopForPerson(data: RunData, attention: String, finish: StepFinish? = null) =
        Change(data.copy(cursor = data.cursor.copy(started = false)), RunState.needs_attention, attention = attention, finish = finish)

    private fun deadlineAfter(duration: String) = clock.instant().plus(parseDuration(duration) ?: Duration.ZERO)

    private fun triggerEmail(data: RunData): Email =
        checkNotNull(data.trigger.email) { "This run was not started by an email" }
}
