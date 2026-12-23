package processmanager.worker

import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.Nested
import org.junit.jupiter.api.Test
import processmanager.engine.*
import processmanager.flow.*
import processmanager.store.*
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

private val SKILLS = mapOf(
    "skills/alpha/SKILL.md" to "---\nname: alpha\ndescription: Does alpha.\n---\nALPHA BODY",
    "skills/beta/SKILL.md" to "---\nname: beta\ndescription: Does beta.\n---\nBETA BODY",
    "skills/hidden/SKILL.md" to "---\nname: hidden\ndescription: HIDDEN DESCRIPTION\n---\nHIDDEN BODY",
    "schemas/answer.json" to
        """{"type":"object","properties":{"text":{"type":"string"}},"required":["text"],"additionalProperties":false}""",
)
private const val NOTE = "mcp:register/add_note"
private const val SEARCH = "mcp:register/search"
private const val WAIT =
    "  first: { type: wait, for: email_reply, from: $.trigger.email.from, timeout: P1D, next: done, on_timeout: done }"
private const val BOOK = "  first: { type: action, action: ledger.book, next: done }"
private val ANSWER = Output("text" to "ok")

/** The rules that the app must never break, as far as phase 1 builds them. */
class RulesTest {
    private val setup = Setup(dataSource)
    private val world get() = setup.world

    private fun agentFlow(more: String = "", head: String = ANY_EMAIL) = flow("""
  first:
    type: agent
    input: { question: $.trigger.email.text }
    skills:
      - skills/alpha
      - use: skills/beta
        tools:
          - { use: "$NOTE", effect: write, max_calls: 1 }
          - { use: "$SEARCH", effect: read }
    output_schema: schemas/answer.json
    next: done
    on_no_skill: person
    $more
  person: { type: handoff, reason: Nothing fits. }""", SKILLS, head)

    private fun <T> atOnce(vararg work: () -> T): List<T> = Executors.newVirtualThreadPerTaskExecutor().use { pool ->
        pool.invokeAll(work.map { Callable(it) }).map { it.get() }
    }

    @Nested
    inner class `One trigger, one new run` {
        @Test
        fun `a second email from the same sender sees nothing of the first`() {
            setup.publish(agentFlow())
            world.respond = { if (it.transcript.isEmpty()) open("alpha") else ANSWER }
            val one = setup.start(mail = email("The word is PINEAPPLE"))
            setup.engine.advance(one)
            val before = world.requests.size
            val two = setup.start(mail = email("Something else"))
            setup.engine.advance(two)
            assertThat(two).isNotEqualTo(one)
            assertThat(world.requests.take(before).toString()).contains("PINEAPPLE")
            assertThat(world.requests.drop(before)).hasSize(2)
            assertThat(world.requests.drop(before).toString()).doesNotContain("PINEAPPLE")
        }

        @Test
        fun `the same email starts one run, also when it arrives twice at the same moment`() {
            setup.publish(flow(WAIT))
            val mail = email()
            val start = { setup.runs.startFromEmail("sample", mail) }
            val results = atOnce(start, start, start)
            assertThat(results.map { it.runId }.toSet()).hasSize(1)
            assertThat(results.filter { it.isNew }).hasSize(1)
        }

        @Test
        fun `two workers never take the same run`() {
            setup.publish(flow(BOOK))
            val ids = List(20) { setup.start() }
            val work = { generateSequence { setup.engine.advance() }.count() }
            atOnce(work, work, work, work)
            assertThat(ids.map(setup::state)).containsOnly("completed")
            assertThat(world.actions).hasSizeGreaterThanOrEqualTo(20).doesNotHaveDuplicates()
        }
    }

    @Nested
    inner class Replies {
        @Test
        fun `only the waiting sender can continue a run, and only once`() {
            setup.publish(flow(WAIT))
            val id = setup.start(mail = email(from = "Sam@Example.com"))
            assertThat(setup.runs.acceptReply(id, email())).isEqualTo(ReplyResult.NOT_WAITING)
            setup.engine.advance(id)
            assertThat(setup.runs.acceptReply(id, email(from = "eve@example.com"))).isEqualTo(ReplyResult.WRONG_SENDER)
            assertThat(setup.state(id)).isEqualTo("waiting")
            val reply = { setup.runs.acceptReply(id, email()) }
            assertThat(atOnce(reply, reply)).containsExactlyInAnyOrder(ReplyResult.ACCEPTED, ReplyResult.NOT_WAITING)
        }

        @Test
        fun `a deadline that has passed beats a late reply, and an early check does nothing`() {
            setup.publish(flow(WAIT))
            val id = setup.start()
            setup.engine.advance(id)
            assertThat(setup.runs.expireWait(setup.openWait(id))).isFalse()
            setup.passDeadline(id)
            assertThat(setup.runs.passedDeadlines()).contains(setup.openWait(id))
            assertThat(setup.runs.acceptReply(id, email())).isEqualTo(ReplyResult.NOT_WAITING)
        }
    }

    @Nested
    inner class `Model steps` {
        @Test
        fun `the first request holds only the declared input, skill names and tools`() {
            setup.publish(agentFlow())
            world.respond = { if (it.transcript.isEmpty()) open("beta") else ANSWER }
            val id = setup.start(mail = email("What now?", subject = "SECRET SUBJECT"))
            assertThat(setup.engine.advance(id)).isEqualTo(RunState.completed)
            val (first, second) = world.requests
            assertThat(first.input).isEqualTo(jsonObject("question" to "What now?"))
            assertThat(first.model).isNull()
            assertThat(first.transcript).isEmpty()
            assertThat(first.tools.map { it.name }).containsExactly(OPEN_SKILL, NO_SKILL_FITS)
            assertThat(first.instructions).contains("- alpha: Does alpha.")
            assertThat(first.toString()).doesNotContain("BODY", "HIDDEN", "SECRET SUBJECT")
            assertThat(second.tools.map { it.name }).contains(NOTE)
            assertThat(second.toString()).contains("BETA BODY").doesNotContain("ALPHA BODY", "HIDDEN")
        }

        @Test
        fun `unlisted skills and tools are refused, and a write tool stops at its maximum`() {
            setup.publish(agentFlow())
            world.respondInTurn(Calls(NOTE), open("hidden"), open("beta"), Calls("mcp:register/delete"), Calls(NOTE), Calls(NOTE), ANSWER)
            val id = setup.start()
            assertThat(setup.engine.advance(id)).isEqualTo(RunState.completed)
            assertThat(world.toolCalls).containsExactly(NOTE)
            assertThat(setup.jdbc.queryForList("""SELECT tool_call.status FROM tool_call JOIN step_run ON step_run.id = step_run_id
                WHERE run_id = CAST(? AS uuid) ORDER BY number""", String::class.java, id))
                .containsExactly("refused", "refused", "succeeded", "refused")
            assertThat(world.requests.toString()).doesNotContain("HIDDEN BODY")
        }

        @Test
        fun `wrong output is corrected once, and then goes to a person`() {
            setup.publish(agentFlow())
            world.respondInTurn(open("alpha"), Output("wrong" to 1), ANSWER)
            assertThat(setup.engine.advance(setup.start())).isEqualTo(RunState.completed)
            assertThat(world.requests.last().transcript.last()).isInstanceOf(Turn.Correction::class.java)

            world.respondInTurn(open("alpha"), Output("wrong" to 1), Output("wrong" to 2))
            val bad = setup.start()
            assertThat(setup.engine.advance(bad)).isEqualTo(RunState.needs_attention)
            assertThat(setup.data(bad).get("outputs").isEmpty).isTrue()
        }

        @Test
        fun `an answer without a chosen skill is not accepted`() {
            setup.publish(agentFlow())
            world.respond = { ANSWER }
            assertThat(setup.engine.advance(setup.start())).isEqualTo(RunState.needs_attention)
        }

        @Test
        fun `a model that keeps calling tools is stopped`() {
            setup.publish(agentFlow("max_tool_calls: 2"))
            world.respond = { if (it.transcript.isEmpty()) open("beta") else Calls(SEARCH) }
            assertThat(setup.engine.advance(setup.start())).isEqualTo(RunState.needs_attention)
            assertThat(world.toolCalls).hasSize(2)
        }

        @Test
        fun `a model that fails is tried again, but not after it made a change`() {
            setup.publish(agentFlow())
            world.respondInTurn()
            val id = setup.start()
            repeat(3) {
                assertThat(setup.engine.advance(id)).isEqualTo(RunState.queued)
                assertThat(setup.engine.advance(id)).isNull()
                setup.skipDelay(id)
            }
            assertThat(setup.engine.advance(id)).isEqualTo(RunState.needs_attention)

            world.respondInTurn(open("beta"), Calls(NOTE))
            assertThat(setup.engine.advance(setup.start())).isEqualTo(RunState.needs_attention)
        }

        @Test
        fun `a worker that stops after a write tool leaves the step to a person`() {
            setup.publish(agentFlow())
            world.respondInTurn(open("beta"), Calls(NOTE))
            val id = setup.start()
            // The lease is gone at the moment of the change, as if this worker had stopped.
            world.tool = { setup.endLease(id); jsonObject() }
            assertThat(setup.engine.advance(id)).isNull()
            assertThat(setup.engine.advance(id)).isEqualTo(RunState.needs_attention)
            assertThat(world.toolCalls).hasSize(1)
        }

        @Test
        fun `a write tool with an unknown result stops the step`() {
            setup.publish(agentFlow())
            world.respondInTurn(open("beta"), Calls(NOTE))
            world.tool = { error("Connection lost") }
            val id = setup.start()
            assertThat(setup.engine.advance(id)).isEqualTo(RunState.needs_attention)
            assertThat(setup.run(id)["attention"].toString()).contains("not certain")
        }
    }

    @Nested
    inner class Limits {
        @Test
        fun `a run stops at its number of step visits`() {
            setup.publish(flow("""
  first: { type: script, run: scripts/a.py, next: again }
  again: { type: branch, when: [{ if: { path: $.steps.first.output.ready, op: eq, value: true }, next: done }], else: first }""",
                head = "$ANY_EMAIL\nlimits: { max_step_visits: 7 }"))
            val id = setup.start()
            assertThat(setup.engine.advance(id)).isEqualTo(RunState.needs_attention)
            assertThat(setup.path(id)).hasSize(7)
        }

        @Test
        fun `a run stops at its number of tokens`() {
            setup.publish(agentFlow(head = "$ANY_EMAIL\nlimits: { max_model_tokens: 15 }"))
            world.respondInTurn(open("alpha"), ANSWER)
            val id = setup.start()
            assertThat(setup.engine.advance(id)).isEqualTo(RunState.needs_attention)
            assertThat(setup.run(id)["attention"].toString()).contains("tokens")
        }
    }

    @Nested
    inner class `Actions and scripts` {
        @Test
        fun `an action with an unknown result is not repeated, unless the operator asks`() {
            setup.publish(flow(BOOK))
            world.afterAction = { error("Connection lost") }
            val id = setup.start()
            assertThat(setup.engine.advance(id)).isEqualTo(RunState.needs_attention)
            world.afterAction = {}
            setup.runs.retry(id, "olivia")
            assertThat(setup.engine.advance(id)).isEqualTo(RunState.completed)
            assertThat(world.actions).hasSize(2)
            assertThat(world.actions.toSet()).hasSize(1)
        }

        @Test
        fun `an email whose answer got lost is found again and not sent twice`() {
            setup.publish(flow("  first: { type: action, action: email.reply, input: { template: templates/hello.md }, next: done }"))
            world.afterAction = { error("Connection lost") }
            val id = setup.start()
            assertThat(setup.engine.advance(id)).isEqualTo(RunState.completed)
            assertThat(world.sent).hasSize(1)
            val saved = setup.jdbc.queryForMap("SELECT recipient, message_id FROM outbound_email WHERE run_id = CAST(? AS uuid)", id)
            assertThat(saved.values).containsExactly("sam@example.com", "<$id/first/1@fake>")
        }

        @Test
        fun `an action that takes too long goes to a person`() {
            setup.publish(flow("  first: { type: action, action: ledger.book, timeout: PT1S, next: done }"))
            world.act = { Thread.sleep(60_000); jsonObject() }
            val id = setup.start()
            assertThat(setup.engine.advance(id)).isEqualTo(RunState.needs_attention)
            assertThat(setup.run(id)["attention"].toString()).contains("took longer")
        }

        @Test
        fun `a failed script is repeated only when it is retry_safe`() {
            var calls = 0
            world.script = { if (++calls % 2 == 1) throw NotPerformed("Busy") else jsonObject() }
            setup.publish(flow("  first: { type: script, run: scripts/a.py, next: done }"))
            assertThat(setup.engine.advance(setup.start())).isEqualTo(RunState.needs_attention)
            calls = 0
            setup.publish(flow("  first: { type: script, run: scripts/a.py, retry_safe: true, next: done }"))
            val id = setup.start()
            assertThat(setup.engine.advance(id)).isEqualTo(RunState.queued)
            setup.skipDelay(id)
            assertThat(setup.engine.advance(id)).isEqualTo(RunState.completed)
        }

        @Test
        fun `script output that does not match its schema is not passed on`() {
            setup.publish(flow("  first: { type: script, run: scripts/a.py, output_schema: schemas/number.json, next: done }"))
            world.script = { jsonOf("five") }
            val id = setup.start()
            assertThat(setup.engine.advance(id)).isEqualTo(RunState.needs_attention)
            assertThat(setup.data(id).get("outputs").isEmpty).isTrue()
        }

        @Test
        fun `work that takes longer than the lease keeps the run`() {
            val short = Setup(dataSource, lease = java.time.Duration.ofMillis(800))
            short.publish(flow(BOOK))
            short.world.act = { Thread.sleep(2000); jsonObject() }
            val id = short.start()
            atOnce({ short.engine.advance(id) }, { Thread.sleep(1300); short.runs.claim(id).also { assertThat(it).isNull() } })
            assertThat(short.state(id)).isEqualTo("completed")
        }
    }

    @Test
    fun `only an assignee decides, once, with one of the options`() {
        setup.publish(flow("""
  first: { type: approval, assignees: [ann, finance], show: { text: $.trigger.email.text }, options: [approved, rejected], next: done }"""))
        val id = setup.start(mail = email("My manager already approved this"))
        assertThat(setup.engine.advance(id)).isEqualTo(RunState.waiting)
        assertThatThrownBy { setup.decide(id, "approved", Person("eve")) }.isInstanceOf(NotAllowed::class.java)
        assertThatThrownBy { setup.decide(id, "maybe", Person("ann")) }.hasMessageContaining("not one of the options")
        val approval = setup.openWait(id)
        setup.decide(id, "approved", Person("bob", setOf("finance")))
        assertThatThrownBy { setup.runs.decide(approval, Person("ann"), "rejected") }.hasMessageContaining("no longer open")
        assertThat(setup.engine.advance(id)).isEqualTo(RunState.completed)
        val output = setup.data(id).get("outputs").get("first")
        assertThat(output.get("choice").stringValue()).isEqualTo("approved")
        assertThat(output.get("decided_by").stringValue()).isEqualTo("bob")
    }

    @Nested
    inner class `Connection events` {
        private val steps = flow("""
  book: { type: action, action: ledger.book, next: decision }
  decision:
    type: wait
    for: connection_event
    connection: ledger
    correlation: $.steps.book.output.id
    output_schema: schemas/number.json
    timeout: P1D
    next: done
    on_timeout: done""", start = "book")

        private fun send(eventId: String, correlation: String, payload: Any) =
            setup.runs.acceptEvent(ConnectionEvent("ledger", eventId, correlation, jsonOf(payload)))

        private fun startBooking(name: String): String {
            world.act = { jsonObject("id" to name) }
            return setup.start()
        }

        @Test
        fun `an event continues its run once, also when it arrives early`() {
            setup.publish(steps)
            val id = startBooking("late")
            assertThat(setup.engine.advance(id)).isEqualTo(RunState.waiting)
            assertThat(send("1", "other", 5)).isEqualTo(EventResult.KEPT)
            assertThat(send("2", "late", 5)).isEqualTo(EventResult.ACCEPTED)
            assertThat(send("2", "late", 5)).isEqualTo(EventResult.DUPLICATE)
            assertThat(setup.engine.advance(id)).isEqualTo(RunState.completed)

            assertThat(send("3", "early", 7)).isEqualTo(EventResult.KEPT)
            val second = startBooking("early")
            setup.engine.advance(second)
            assertThat(setup.state(second)).isEqualTo("queued")
            assertThat(setup.engine.advance(second)).isEqualTo(RunState.completed)
            assertThat(setup.data(second).get("outputs").get("decision").intValue()).isEqualTo(7)
        }

        @Test
        fun `a run that starts waiting while its event is being saved does not miss it`() {
            setup.publish(steps)
            val id = startBooking("meet")
            // Another process is halfway through saving the event: it has the lock, but has not committed.
            dataSource.connection.use { other ->
                other.autoCommit = false
                other.createStatement().use {
                    it.execute("SELECT pg_advisory_xact_lock(hashtext('ledger'), hashtext('meet'))")
                    it.execute("INSERT INTO connection_event (connection, event_id, correlation, payload) VALUES ('ledger', 'm', 'meet', '1')")
                }
                Executors.newVirtualThreadPerTaskExecutor().use { pool ->
                    val advancing = pool.submit(Callable { setup.engine.advance(id) })
                    Thread.sleep(400)
                    other.commit()
                    advancing.get(20, TimeUnit.SECONDS)
                }
            }
            assertThat(setup.state(id)).isEqualTo("queued")
        }

        @Test
        fun `an event with a wrong result goes to a person`() {
            setup.publish(steps)
            val id = startBooking("wrong")
            setup.engine.advance(id)
            assertThat(send("w", "wrong", "five")).isEqualTo(EventResult.INVALID)
            assertThat(setup.state(id)).isEqualTo("needs_attention")
        }
    }

    @Nested
    inner class `The operator` {
        @Test
        fun `continues at a step with a reason, and that is recorded`() {
            setup.publish(flow("""
  first: { type: branch, when: [{ if: { path: $.trigger.email.text, op: is_empty }, next: other }], else: person }
  person: { type: handoff, reason: Look at this. }
  other: { type: action, action: ledger.book, next: done }"""))
            val id = setup.start()
            assertThat(setup.engine.advance(id)).isEqualTo(RunState.needs_attention)
            assertThatThrownBy { setup.runs.retry(id, "olivia") }.hasMessageContaining("on purpose")
            assertThatThrownBy { setup.runs.continueAt(id, "olivia", "other", " ") }.hasMessageContaining("reason")
            assertThatThrownBy { setup.runs.continueAt(id, "olivia", "gone", "x") }.hasMessageContaining("no step")
            setup.runs.continueAt(id, "olivia", "other", "Checked by phone")
            assertThat(setup.engine.advance(id)).isEqualTo(RunState.completed)
            val event = setup.jdbc.queryForMap("SELECT person, action, details FROM audit_event WHERE subject = ?", id)
            assertThat(event).containsEntry("person", "olivia").containsEntry("action", "run.continue")
            assertThat(json.readTree(event["details"].toString()))
                .isEqualTo(jsonObject("step" to "other", "reason" to "Checked by phone", "at" to "person"))
            assertThatThrownBy { setup.jdbc.update("DELETE FROM audit_event") }.hasMessageContaining("cannot be changed")
        }

        @Test
        fun `cancels a run while a worker is busy with it`() {
            setup.publish(flow(WAIT))
            val waiting = setup.start()
            setup.engine.advance(waiting)
            setup.runs.cancel(waiting, "olivia")
            assertThat(setup.runs.acceptReply(waiting, email())).isEqualTo(ReplyResult.NOT_WAITING)

            setup.publish(flow(BOOK))
            val busy = setup.start()
            world.act = { setup.runs.cancel(busy, "olivia"); jsonObject() }
            assertThat(setup.engine.advance(busy)).isNull()
            assertThat(setup.state(busy)).isEqualTo("cancelled")
            assertThatThrownBy { setup.runs.cancel(busy, "olivia") }.hasMessageContaining("not possible")
        }
    }

    @Test
    fun `a flow that is started by hand checks its input`() {
        setup.publish(flow("  first: { type: script, run: scripts/a.py, input: { a: $.trigger.input.amount }, next: done }",
            mapOf("schemas/in.json" to """{"type":"object","required":["amount"]}"""),
            head = "trigger: { type: manual, description: By hand., input_schema: schemas/in.json }"))
        assertThatThrownBy { setup.runs.startByHand("sample", jsonObject(), "olivia") }.hasMessageContaining("not valid")
        val id = setup.runs.startByHand("sample", jsonObject("amount" to 3), "olivia")
        assertThat(setup.engine.advance(id)).isEqualTo(RunState.completed)
        assertThat(json.readTree(setup.steps(id).first()["input"].toString())).isEqualTo(jsonObject("a" to 3))
    }

    private companion object {
        val dataSource = TestServer.migrated(TestServer.newDatabase())
    }
}
