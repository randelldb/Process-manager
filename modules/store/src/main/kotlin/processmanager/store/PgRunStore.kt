package processmanager.store

import processmanager.engine.*
import processmanager.flow.*
import tools.jackson.databind.JsonNode
import tools.jackson.module.kotlin.readValue
import java.sql.ResultSet
import java.time.Duration
import java.time.Instant
import java.util.UUID

data class Person(val id: String, val groups: Set<String> = emptySet())

data class StartedRun(val runId: String, val isNew: Boolean)

enum class ReplyResult { ACCEPTED, NOT_WAITING, WRONG_SENDER, DUPLICATE }
enum class EventResult { ACCEPTED, KEPT, DUPLICATE, INVALID }

/** An event of a connection. The eventId recognises a repeat, and the correlation finds the run. */
data class ConnectionEvent(val connection: String, val eventId: String, val correlation: String, val payload: JsonNode)

class NotAllowed(message: String) : RuntimeException(message)

/**
 * Keeps runs in PostgreSQL. The run and wait tables are also the queue: saving a step and
 * making the next one ready is one change of one row, in one transaction.
 */
class PgRunStore(
    private val database: Database,
    private val flows: FlowStore,
    override val lease: Duration = Duration.ofMinutes(1),
    /** The name of this worker, for operators. */
    private val worker: String = "worker",
) : RunStore {

    private data class RunRow(val id: String, val state: RunState, val fence: Long, val data: RunData, val now: Instant)
    private data class WaitRow(val id: String, val sender: String?, val kind: String, val isPast: Boolean)

    private fun flowOf(data: RunData): Flow = flows.load(data.flow, data.version)

    // Starting runs

    /** Starts a run for an email. The same email never starts a second run. */
    fun startFromEmail(flowKey: String, email: Email): StartedRun {
        if (flows.current(flowKey).definition.trigger !is EmailTrigger) {
            throw NotPossible("The flow \"$flowKey\" is not started by email")
        }
        val clean = email.normalized()
        return database.transaction {
            if (storeEmail(clean)) StartedRun(insertRun(flowKey, TriggerData(email = clean)), isNew = true)
            else StartedRun(database.first("SELECT id FROM run WHERE trigger_message_id = :id", "id" to clean.messageId) { it.getString(1) }
                ?: throw NotPossible("This email was already used as a reply"), isNew = false)
        }
    }

    fun startByHand(flowKey: String, input: JsonNode, person: String): String {
        val flow = flows.current(flowKey)
        val trigger = flow.definition.trigger as? ManualTrigger
            ?: throw NotPossible("The flow \"$flowKey\" is not started by hand")
        val clean = input.cleaned()
        trigger.inputSchema?.let { schemaProblem(flow.files.getValue(it), clean) }
            ?.let { throw NotPossible("The input is not valid: $it") }
        return database.transaction {
            insertRun(flowKey, TriggerData(input = clean)).also { database.audit(person, "run.start", it) }
        }
    }

    private fun insertRun(flowKey: String, trigger: TriggerData): String {
        val version = flows.currentVersion(flowKey)
        val data = RunData.start(flows.load(flowKey, version), UUID.randomUUID().toString(), version, Instant.now(), trigger)
        database.update(
            """INSERT INTO run (id, flow_key, version, state, current_step, data, trigger_message_id)
               VALUES (CAST(:id AS uuid), :flow, :version, 'queued', :step, CAST(:data AS jsonb), :message)""",
            "id" to data.id, "flow" to flowKey, "version" to version, "step" to data.cursor.step,
            "data" to toJson(data), "message" to trigger.email?.messageId)
        return data.id
    }

    // What the engine uses

    override fun claim(runId: String?): Claim? {
        val row = database.first(
            """UPDATE run SET state = 'running', lease_owner = :worker, fence = fence + 1, updated_at = now(),
                 lease_until = clock_timestamp() + :lease * interval '1 millisecond'
               WHERE id = (
                 SELECT id FROM run WHERE (CAST(:id AS uuid) IS NULL OR id = CAST(:id AS uuid))
                   AND ((state = 'queued' AND ready_at <= clock_timestamp())
                     OR (state = 'running' AND lease_until < clock_timestamp()))
                 ORDER BY ready_at LIMIT 1 FOR UPDATE SKIP LOCKED)
               RETURNING *, now() AS now""",
            "id" to runId, "worker" to worker, "lease" to lease.toMillis(), read = ::readRun) ?: return null
        return Claim(row.id, row.fence, flowOf(row.data), row.data)
    }

    override fun renew(claim: Claim) = requireHeld(database.update(
        "UPDATE run SET lease_until = clock_timestamp() + :lease * interval '1 millisecond' WHERE $HELD",
        "id" to claim.runId, "fence" to claim.fence, "lease" to lease.toMillis()))

    override fun begin(claim: Claim, data: RunData, input: JsonNode?) = database.transaction {
        saveData(claim, data)
        database.update(
            """UPDATE step_run SET status = 'interrupted', finished_at = clock_timestamp()
               WHERE run_id = CAST(:id AS uuid) AND status = 'started'""", "id" to claim.runId)
        database.update(
            """INSERT INTO step_run (run_id, step, visit, attempt, input)
               VALUES (CAST(:id AS uuid), :step, :visit, :attempt, CAST(:input AS jsonb))""",
            "id" to claim.runId, "step" to data.cursor.step, "visit" to data.cursor.visit,
            "attempt" to data.cursor.attempt, "input" to toJson(input))
        Unit
    }

    override fun beginToolCall(claim: Claim, data: RunData, call: ToolCallRecord) = database.transaction {
        saveData(claim, data)
        database.update(
            """INSERT INTO tool_call (step_run_id, number, tool, effect, input)
               SELECT id, :number, :tool, :effect, CAST(:input AS jsonb) FROM step_run
               WHERE run_id = CAST(:id AS uuid) AND status = 'started'""",
            "id" to claim.runId, "number" to call.number, "tool" to call.tool,
            "effect" to call.effect?.name, "input" to toJson(call.input))
        Unit
    }

    override fun finishToolCall(claim: Claim, number: Int, result: ToolCallResult) = database.transaction {
        hold(claim)
        database.update(
            """UPDATE tool_call SET status = :status, output = CAST(:output AS jsonb), error = :error, finished_at = clock_timestamp()
               WHERE number = :number
                 AND step_run_id = (SELECT id FROM step_run WHERE run_id = CAST(:id AS uuid) AND status = 'started')""",
            "id" to claim.runId, "number" to number, "status" to result.status.name,
            "output" to toJson(result.output), "error" to result.error?.cleaned())
        Unit
    }

    override fun commit(claim: Claim, change: Change) = database.transaction {
        hold(claim)
        save(claim.runId, change)
    }

    /** Locks the run and makes sure that this worker still has it. */
    private fun hold(claim: Claim) = requireHeld(
        database.list("SELECT id FROM run WHERE $HELD FOR UPDATE", "id" to claim.runId, "fence" to claim.fence) { true }.size)

    private fun saveData(claim: Claim, data: RunData) = requireHeld(database.update(
        "UPDATE run SET data = CAST(:data AS jsonb), current_step = :step, updated_at = now() WHERE $HELD",
        "id" to claim.runId, "fence" to claim.fence, "data" to toJson(data), "step" to data.cursor.step))

    private fun requireHeld(rows: Int) {
        if (rows != 1) throw LeaseLost()
    }

    /** Saves a change of a run that is locked by this transaction. */
    private fun save(runId: String, change: Change) {
        change.finish?.let { finish ->
            val report = finish.report
            database.update(
                """UPDATE step_run SET status = :status, output = CAST(:output AS jsonb), error = :error,
                     model = coalesce(:model, model), tokens = coalesce(:tokens, tokens),
                     skills = coalesce(CAST(:skills AS jsonb), skills),
                     finished_at = CASE WHEN :status = 'waiting' THEN NULL ELSE clock_timestamp() END
                   WHERE run_id = CAST(:id AS uuid) AND status IN ('started', 'waiting')""",
                "id" to runId, "status" to finish.status.name, "output" to toJson(finish.output),
                "error" to finish.error?.cleaned(), "model" to report.model, "tokens" to report.tokens,
                "skills" to toJson(report.skills))
            report.sentEmail?.let { mail ->
                database.update(
                    """INSERT INTO outbound_email (key, run_id, message_id, recipient, subject, body)
                       VALUES (:key, CAST(:id AS uuid), :message, :to, :subject, :body) ON CONFLICT (key) DO NOTHING""",
                    "key" to mail.key, "id" to runId, "message" to mail.messageId, "to" to mail.to,
                    "subject" to mail.subject, "body" to mail.body)
            }
        }
        // Only a change by the worker itself keeps the lease. Every other change ends it.
        database.update(
            """UPDATE run SET data = CAST(:data AS jsonb), state = :state, current_step = :step, outcome = :outcome,
                 attention = :attention, ready_at = now() + :delay * interval '1 second', updated_at = now(),
                 fence = CASE WHEN :state = 'running' THEN fence ELSE fence + 1 END,
                 lease_owner = CASE WHEN :state = 'running' THEN lease_owner END,
                 lease_until = CASE WHEN :state = 'running' THEN lease_until END
               WHERE id = CAST(:id AS uuid)""",
            "id" to runId, "data" to toJson(change.data), "state" to change.state.name, "step" to change.data.cursor.step,
            "outcome" to change.outcome, "attention" to change.attention?.cleaned(), "delay" to change.delaySeconds)
        change.wait?.let { openWait(change.data, it) }
    }

    private fun openWait(data: RunData, wait: Wait) {
        val id = UUID.randomUUID().toString()
        val target = wait.target
        val event = target as? WaitFor.ConnectionEvent
        database.update(
            """INSERT INTO wait (id, run_id, step, kind, sender, connection, correlation, deadline)
               VALUES (CAST(:id AS uuid), CAST(:run AS uuid), :step, :kind, :sender, :connection, :correlation, CAST(:deadline AS timestamptz))""",
            "id" to id, "run" to data.id, "step" to data.cursor.step,
            "kind" to when (target) {
                is WaitFor.EmailReply -> EMAIL_REPLY_KIND
                is WaitFor.ConnectionEvent -> "connection_event"
                is WaitFor.Approval -> "approval"
            },
            "sender" to (target as? WaitFor.EmailReply)?.sender, "connection" to event?.connection,
            "correlation" to event?.correlation, "deadline" to wait.deadline)
        if (target is WaitFor.Approval) {
            database.update(
                """INSERT INTO approval (wait_id, assignees, show, options)
                   VALUES (CAST(:id AS uuid), CAST(:assignees AS jsonb), CAST(:show AS jsonb), CAST(:options AS jsonb))""",
                "id" to id, "assignees" to toJson(target.assignees), "show" to toJson(target.show), "options" to toJson(target.options))
        }
        if (event != null) matchEvent(event.connection, event.correlation)
    }

    // Answers for a waiting run

    /** Gives a reply to a run, but only when that run is waiting for this sender. */
    fun acceptReply(runId: String, email: Email): ReplyResult {
        val clean = email.normalized()
        return database.transaction {
            val run = lockRun(runId)
            val wait = openWaitOf(runId)
            when {
                run == null || wait == null || wait.kind != EMAIL_REPLY_KIND || wait.isPast -> ReplyResult.NOT_WAITING
                wait.sender != clean.from -> ReplyResult.WRONG_SENDER
                !storeEmail(clean) -> ReplyResult.DUPLICATE
                else -> {
                    closeWait(wait.id, "answered")
                    save(runId, resumeWithAnswer(flowOf(run.data), run.data, jsonOf(clean), clean))
                    ReplyResult.ACCEPTED
                }
            }
        }
    }

    /** Records the decision of a person. The caller has already established who that person is. */
    fun decide(approvalId: String, person: Person, choice: String, comment: String = "") = database.transaction {
        data class Approval(val runId: String, val assignees: List<String>, val options: List<String>)
        val approval = database.first(
            "SELECT run_id, assignees, options FROM approval JOIN wait ON wait.id = wait_id WHERE wait_id = CAST(:id AS uuid)",
            "id" to approvalId) { Approval(it.getString(1), json.readValue(it.getString(2)), json.readValue(it.getString(3))) }
            ?: throw NotPossible("This approval does not exist")
        if (approval.assignees.none { it == person.id || it in person.groups }) {
            throw NotAllowed("${person.id} may not decide on this request")
        }
        if (choice !in approval.options) throw NotPossible("\"$choice\" is not one of the options")
        val run = lockRun(approval.runId)
        val wait = openWaitOf(approval.runId)
        if (run == null || wait?.id != approvalId || wait.isPast) throw NotPossible("This approval is no longer open")

        val note = comment.cleaned()
        database.update(
            """UPDATE approval SET choice = :choice, decided_by = :person, comment = :comment, decided_at = :at
               WHERE wait_id = CAST(:id AS uuid)""",
            "id" to approvalId, "choice" to choice, "person" to person.id, "comment" to note, "at" to run.now)
        database.audit(person.id, "approval.decide", run.id, mapOf("choice" to choice, "comment" to note))
        closeWait(wait.id, "answered")
        save(run.id, resumeWithAnswer(flowOf(run.data), run.data, decisionOutput(choice, person.id, note, run.now)))
    }

    /**
     * Takes in an event of a connection that has already been proved genuine. An event that
     * arrives before its run waits for it is kept.
     */
    fun acceptEvent(event: ConnectionEvent): EventResult = database.transaction {
        val isNew = database.update(
            """INSERT INTO connection_event (connection, event_id, correlation, payload)
               VALUES (:connection, :event, :correlation, CAST(:payload AS jsonb)) ON CONFLICT DO NOTHING""",
            "connection" to event.connection, "event" to event.eventId, "correlation" to event.correlation,
            "payload" to toJson(event.payload.cleaned())) == 1
        if (isNew) matchEvent(event.connection, event.correlation) else EventResult.DUPLICATE
    }

    /** Brings a stored event and an open wait together. The lock stops the two from just missing each other. */
    private fun matchEvent(connection: String, correlation: String): EventResult {
        val pair = arrayOf<Pair<String, Any?>>("connection" to connection, "correlation" to correlation)
        database.list("SELECT pg_advisory_xact_lock(hashtext(:connection), hashtext(:correlation))", *pair) { true }
        val waiting = database.first(
            "SELECT id, run_id FROM wait WHERE state = 'open' AND connection = :connection AND correlation = :correlation LIMIT 1",
            *pair) { it.getString(1) to it.getString(2) }
        val event = database.first(
            """SELECT event_id, payload FROM connection_event
               WHERE used_by IS NULL AND connection = :connection AND correlation = :correlation
               ORDER BY received_at LIMIT 1""", *pair) { it.getString(1) to json.readTree(it.getString(2)) }
        if (waiting == null || event == null) return EventResult.KEPT
        val (waitId, runId) = waiting
        val (eventId, payload) = event
        val run = lockRun(runId)
        val wait = openWaitOf(runId)
        if (run == null || wait?.id != waitId || wait.isPast) return EventResult.KEPT

        database.update(
            "UPDATE connection_event SET used_by = CAST(:wait AS uuid) WHERE connection = :connection AND event_id = :event",
            "wait" to waitId, "connection" to connection, "event" to eventId)
        closeWait(waitId, "answered")
        val flow = flowOf(run.data)
        val schema = (flow.step(run.data.cursor.step) as WaitStep).outputSchema!!
        val problem = schemaProblem(flow.files.getValue(schema), payload)
        if (problem != null) {
            val attention = "The event from $connection does not match its schema: $problem"
            save(runId, Change(run.data, RunState.needs_attention, attention = attention,
                finish = StepFinish(FinishStatus.failed, error = attention)))
            return EventResult.INVALID
        }
        save(runId, resumeWithAnswer(flow, run.data, payload))
        return EventResult.ACCEPTED
    }

    /** The waits whose deadline has passed, the oldest first. */
    fun passedDeadlines(limit: Int = 100): List<String> = database.list(
        "SELECT id FROM wait WHERE state = 'open' AND deadline <= clock_timestamp() ORDER BY deadline LIMIT :limit",
        "limit" to limit) { it.getString(1) }

    /** Continues a run whose deadline has passed. Does nothing when the answer came first. */
    fun expireWait(waitId: String): Boolean = database.transaction {
        val runId = database.first("SELECT run_id FROM wait WHERE id = CAST(:id AS uuid)", "id" to waitId) { it.getString(1) }
        val run = runId?.let(::lockRun)
        val wait = runId?.let(::openWaitOf)
        if (run == null || wait?.id != waitId || !wait.isPast) false
        else {
            closeWait(waitId, "timed_out")
            save(run.id, resumeAfterTimeout(flowOf(run.data), run.data))
            true
        }
    }

    // What an operator can do

    fun retry(runId: String, person: String) =
        operate(runId, person, "run.retry", emptyMap(), setOf(RunState.needs_attention)) { retryStep(flowOf(it), it) }

    fun continueAt(runId: String, person: String, step: String, reason: String) {
        if (reason.isBlank()) throw NotPossible("Continuing at another step needs a reason")
        operate(runId, person, "run.continue", mapOf("step" to step, "reason" to reason), setOf(RunState.needs_attention)) {
            continueAt(flowOf(it), it, step)
        }
    }

    fun cancel(runId: String, person: String, reason: String = "") {
        val open = setOf(RunState.queued, RunState.running, RunState.waiting, RunState.needs_attention)
        operate(runId, person, "run.cancel", mapOf("reason" to reason), open) { data ->
            database.update("UPDATE wait SET state = 'cancelled', closed_at = now() WHERE run_id = CAST(:id AS uuid) AND state = 'open'",
                "id" to runId)
            database.update(
                """UPDATE step_run SET status = 'cancelled', finished_at = clock_timestamp()
                   WHERE run_id = CAST(:id AS uuid) AND status IN ('started', 'waiting')""", "id" to runId)
            Change(data, RunState.cancelled)
        }
    }

    private fun operate(
        runId: String, person: String, action: String, details: Map<String, String>, from: Set<RunState>, change: (RunData) -> Change,
    ) = database.transaction {
        val run = lockRun(runId) ?: throw NotPossible("This run does not exist")
        if (run.state !in from) throw NotPossible("This is not possible for a run that is ${run.state}")
        database.audit(person, action, runId, details + ("at" to run.data.cursor.step))
        save(runId, change(run.data))
    }

    // Rows

    private fun readRun(row: ResultSet) = RunRow(row.getString("id"), RunState.valueOf(row.getString("state")),
        row.getLong("fence"), json.readValue(row.getString("data")), row.getTimestamp("now").toInstant())

    private fun lockRun(runId: String): RunRow? = database.first(
        "SELECT *, now() AS now FROM run WHERE id = CAST(:id AS uuid) FOR UPDATE", "id" to runId, read = ::readRun)

    private fun openWaitOf(runId: String): WaitRow? = database.first(
        """SELECT id, sender, kind, coalesce(deadline <= clock_timestamp(), false) AS is_past
           FROM wait WHERE run_id = CAST(:id AS uuid) AND state = 'open'""", "id" to runId) {
        WaitRow(it.getString("id"), it.getString("sender"), it.getString("kind"), it.getBoolean("is_past"))
    }

    private fun closeWait(waitId: String, state: String) {
        database.update("UPDATE wait SET state = :state, closed_at = now() WHERE id = CAST(:id AS uuid)", "id" to waitId, "state" to state)
    }

    /** Returns false when this email was stored before. */
    private fun storeEmail(email: Email): Boolean = database.update(
        "INSERT INTO email (message_id, sender, content) VALUES (:id, :sender, CAST(:content AS jsonb)) ON CONFLICT DO NOTHING",
        "id" to email.messageId, "sender" to email.from, "content" to toJson(email)) == 1

    private companion object {
        const val EMAIL_REPLY_KIND = "email_reply"
        const val HELD = "id = CAST(:id AS uuid) AND fence = :fence AND state = 'running' AND lease_until > clock_timestamp()"
    }
}
