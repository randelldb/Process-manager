package processmanager.worker

import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.DisplayName
import org.junit.jupiter.api.Nested
import org.junit.jupiter.api.Test
import org.junit.jupiter.params.ParameterizedTest
import org.junit.jupiter.params.provider.CsvSource
import processmanager.engine.*
import processmanager.flow.*
import processmanager.store.Publication
import processmanager.store.ReplyResult
import java.lang.reflect.InvocationTargetException
import java.lang.reflect.Proxy

private val COMPLETE = jsonObject("software_name" to "Drawboard", "supplier" to null, "purpose" to "Drawing",
    "number_of_users" to 3, "missing" to emptyList<String>())
private val INCOMPLETE = COMPLETE.deepCopy().also { it.putNull("purpose") }.also { it.putArray("missing").add("purpose") }

/** The checks of phase 1 in the handover plan. */
class PhaseOneTest {
    private val setup = Setup(dataSource)

    /** Answers the fixed example: the purpose is missing until enough replies have come in. */
    private fun Setup.answerFixedFlow(repliesNeeded: Int, status: String) {
        world.respond = { Output(if (it.input.get("replies").size() < repliesNeeded) INCOMPLETE else COMPLETE) }
        world.script = { jsonObject("status" to status) }
    }

    private fun startFixed(repliesNeeded: Int, status: String): String {
        setup.publish(example("software-approval"))
        setup.answerFixedFlow(repliesNeeded, status)
        return setup.start("software-approval")
    }

    @Nested
    @DisplayName("1. Both example flows run to each of their outcomes")
    inner class Outcomes {
        @Test
        fun `box of skills - answered`() {
            setup.publish(example("software-approval-box"))
            setup.world.script = { jsonObject("supplier" to it.path) }
            setup.world.respondInTurn(open("new-software"), Calls("script:new-software/find_supplier.py", "software" to "Drawboard"),
                Output("text" to "We received your request."))
            val id = setup.start("software-approval-box")
            assertThat(setup.engine.advance(id)).isEqualTo(RunState.completed)
            assertThat(setup.run(id)["outcome"]).isEqualTo("answered")
            val step = setup.steps(id).first()
            assertThat(step["skills"].toString()).isEqualTo("""["new-software"]""")
            assertThat(step["model"]).isEqualTo("fake/model")
            assertThat(step["tokens"]).isEqualTo(30L)
            val mail = setup.world.sent.single().mail
            assertThat(listOf(mail.to, mail.subject, mail.body)).containsExactly("sam@example.com", "Re: Question", "We received your request.\n")
        }

        @Test
        fun `box of skills - no skill fits`() {
            setup.publish(example("software-approval-box"))
            setup.world.respondInTurn(Calls(NO_SKILL_FITS, "reason" to "About a chair"))
            val id = setup.start("software-approval-box")
            assertThat(setup.engine.advance(id)).isEqualTo(RunState.needs_attention)
            assertThat(setup.path(id)).containsExactly("handle_request", "hand_to_operator")
            assertThat(setup.world.sent).isEmpty()
        }

        @Test
        fun `fixed flow - already approved`() {
            val id = startFixed(0, "approved")
            assertThat(setup.engine.advance(id)).isEqualTo(RunState.completed)
            assertThat(setup.run(id)["outcome"]).isEqualTo("already_approved")
        }

        @Test
        fun `fixed flow - decided, after one question`() {
            val id = startFixed(1, "unknown")
            assertThat(setup.engine.advance(id)).isEqualTo(RunState.waiting)
            assertThat(setup.runs.acceptReply(id, email())).isEqualTo(ReplyResult.ACCEPTED)
            assertThat(setup.engine.advance(id)).isEqualTo(RunState.waiting)
            setup.decide(id, "rejected")
            assertThat(setup.engine.advance(id)).isEqualTo(RunState.completed)
            assertThat(setup.run(id)["outcome"]).isEqualTo("decided")
            assertThat(setup.world.sent).hasSize(2)
            assertThat(setup.world.sent[0].mail.body).contains("details: purpose.")
            assertThat(setup.world.sent[1].mail.body).contains("rejected")
        }

        @Test
        fun `fixed flow - no answer`() {
            val id = startFixed(1, "unknown")
            setup.engine.advance(id)
            setup.timeOut(id)
            assertThat(setup.engine.advance(id)).isEqualTo(RunState.completed)
            assertThat(setup.run(id)["outcome"]).isEqualTo("no_answer")
        }

        @Test
        fun `fixed flow - to the operator after two questions`() {
            val id = startFixed(9, "unknown")
            repeat(2) {
                assertThat(setup.engine.advance(id)).isEqualTo(RunState.waiting)
                setup.runs.acceptReply(id, email())
            }
            assertThat(setup.engine.advance(id)).isEqualTo(RunState.needs_attention)
            assertThat(setup.world.sent).hasSize(2)
        }

        @Test
        fun `fixed flow - to the operator when nobody decides`() {
            val id = startFixed(0, "unknown")
            assertThat(setup.engine.advance(id)).isEqualTo(RunState.waiting)
            setup.timeOut(id)
            assertThat(setup.engine.advance(id)).isEqualTo(RunState.needs_attention)
            assertThat(setup.run(id)["attention"]).isEqualTo("The flow could not finish by itself.")
        }
    }

    @Nested
    @DisplayName("2. The core knows no process")
    inner class Neutral {
        @Test
        fun `a new database has no flows`() {
            val empty = Setup(TestServer.migrated(TestServer.newDatabase()))
            assertThat(empty.jdbc.queryForList("SELECT * FROM flow")).isEmpty()
        }

        @Test
        fun `the code of the core does not mention an example`() {
            val words = mutableSetOf("valtimo", "software", "catalogue")
            for (folder in PROJECT.resolve("examples").toFile().listFiles()!!) {
                val flow = (validateFlow(example(folder.name), catalog) as Validation.Valid).flow
                words += flow.definition.key
                words += flow.skills.keys
            }
            val pattern = Regex(words.joinToString("|") { it.replace("-", "[-_ ]?") }, RegexOption.IGNORE_CASE)
            val files = listOf("modules", "apps").flatMap { root ->
                PROJECT.resolve(root).toFile().walk().onEnter { it.name != "build" && it.name != "test" }.filter { it.isFile }
            }
            assertThat(files).hasSizeGreaterThan(25)
            assertThat(files.mapNotNull { file -> pattern.find(file.readText())?.let { "${file.path}: ${it.value}" } }).isEmpty()
        }
    }

    @Nested
    @DisplayName("3. A worker that stops at any moment repeats nothing")
    inner class Restart {
        private inner class Crash : RuntimeException()

        /** Stops the worker at one exact moment: just before or just after a call to the database or the outside world. */
        private inner class CrashingEngine(setup: Setup, private val crashAt: Int) {
            private var moment = 0
            @Volatile
            var crashed = false
                private set

            @Synchronized
            private fun pass() {
                if (crashed || moment++ == crashAt) {
                    crashed = true
                    throw Crash()
                }
            }

            private inline fun <reified T : Any> wrap(target: T): T =
                Proxy.newProxyInstance(T::class.java.classLoader, arrayOf(T::class.java)) { _, method, args ->
                    if (method.name == "getLease") return@newProxyInstance method.invoke(target)
                    pass()
                    val result = try {
                        method.invoke(target, *args.orEmpty())
                    } catch (error: InvocationTargetException) {
                        throw error.targetException
                    }
                    pass()
                    result
                } as T

            private val ports = setup.world.ports
            val engine = Engine(wrap<RunStore>(setup.runs), Ports(wrap<ModelClient>(ports.model), wrap<ScriptRunner>(ports.scripts),
                wrap<MailSender>(ports.mail), wrap<ActionCaller>(ports.actions), wrap<ToolCaller>(ports.tools)))
        }

        @ParameterizedTest
        @CsvSource("software-approval, 2", "software-approval-box, 1")
        fun `finishes the run with every email sent once`(key: String, emails: Int) {
            setup.publish(example(key))
            var crashAt = 0
            while (true) {
                val current = Setup(dataSource)
                if (key == "software-approval") current.answerFixedFlow(1, "unknown")
                else current.world.respond = { if (it.transcript.isEmpty()) open("renewal") else Output("text" to "Noted.") }
                val crashing = CrashingEngine(current, crashAt)
                val id = current.start(key)

                fun advance(): String {
                    if (!crashing.crashed) {
                        try {
                            crashing.engine.advance(id)
                        } catch (_: Crash) {
                            // The next worker takes over below.
                        }
                        if (!crashing.crashed) return current.state(id)
                        current.endLease(id)
                    }
                    current.engine.advance(id)
                    return current.state(id)
                }
                if (key == "software-approval") {
                    assertThat(advance()).describedAs("crash $crashAt").isEqualTo("waiting")
                    assertThat(current.runs.acceptReply(id, email())).isEqualTo(ReplyResult.ACCEPTED)
                    assertThat(advance()).describedAs("crash $crashAt").isEqualTo("waiting")
                    current.decide(id, "approved")
                }
                assertThat(advance()).describedAs("crash $crashAt").isEqualTo("completed")
                assertThat(current.world.sent.map { it.key }).describedAs("crash $crashAt").hasSize(emails).doesNotHaveDuplicates()
                if (!crashing.crashed) break
                crashAt += 1
            }
            assertThat(crashAt).isGreaterThan(15)
        }

        @Test
        fun `an action that nobody can look up goes to a person instead of being repeated`() {
            setup.publish(flow("  first: { type: action, action: ledger.book, next: done }"))
            val id = setup.start()
            // Two moments each for claim and begin, then one before and one after the action.
            assertThatThrownBy { CrashingEngine(setup, 5).engine.advance(id) }.isInstanceOf(Crash::class.java)
            assertThat(setup.world.actions).hasSize(1)
            setup.endLease(id)
            assertThat(setup.engine.advance(id)).isEqualTo(RunState.needs_attention)
            assertThat(setup.world.actions).hasSize(1)
        }

        @Test
        fun `a worker that lost its lease can no longer save anything`() {
            setup.publish(flow("  first: { type: action, action: ledger.book, next: done }"))
            val id = setup.start()
            val old = setup.runs.claim(id)!!
            assertThat(setup.runs.claim(id)).isNull()
            setup.endLease(id)
            assertThat(setup.runs.claim(id)).isNotNull()
            assertThatThrownBy { setup.runs.commit(old, Change(old.data, RunState.completed)) }.isInstanceOf(LeaseLost::class.java)
            assertThatThrownBy { setup.runs.renew(old) }.isInstanceOf(LeaseLost::class.java)
        }
    }

    @Nested
    @DisplayName("4. A wrong flow cannot be published")
    inner class Publishing {
        private fun refusal(files: FlowFiles) =
            (setup.flows.publish(files, "olivia", catalog) as Publication.Refused).problems.joinToString("\n")

        private val script = "{ type: script, run: scripts/a.py, next: "

        @Test
        fun `an unreachable step`() {
            assertThat(refusal(flow("  first: ${script}done }\n  lost: ${script}done }"))).contains("can never be reached")
        }

        @Test
        fun `a missing file`() {
            assertThat(refusal(flow("  first: { type: script, run: scripts/gone.py, next: done }"))).contains("does not exist")
        }

        @Test
        fun `an endless loop`() {
            assertThat(refusal(flow("  first: { type: branch, when: [{ if: { path: \$.trigger.email.text, op: is_empty }, next: done }], else: a }\n" +
                "  a: ${script}b }\n  b: ${script}a }"))).contains("endless loop")
        }

        @Test
        fun `a flow whose own test fails`() {
            val files = example("software-approval").toMutableMap()
            files.computeIfPresent("tests/decided.yaml") { _, text -> text.replace("outcome: decided", "outcome: other") }
            assertThat(refusal(files)).contains("Expected outcome other")
        }

        @Test
        fun `nobody can publish without a name`() {
            assertThatThrownBy { setup.flows.publish(example("software-approval-box"), " ", catalog) }.hasMessageContaining("name of the person")
        }
    }

    @Nested
    @DisplayName("5. A run keeps its version")
    inner class Versions {
        private fun waitingFor(outcome: String) = flow("""
  first: { type: wait, for: email_reply, from: $.trigger.email.from, timeout: P1D, next: $outcome, on_timeout: done }
  $outcome: { type: end, outcome: $outcome }""")

        @Test
        fun `version 2 does not change a waiting version 1 run`() {
            val first = setup.publish(waitingFor("old"))
            val waiting = setup.start().also { setup.engine.advance(it) }
            assertThat(setup.publish(waitingFor("new"))).isEqualTo(first + 1)
            val later = setup.start().also { setup.engine.advance(it) }

            val restarted = Setup(dataSource)
            for (id in listOf(waiting, later)) {
                restarted.runs.acceptReply(id, email())
                restarted.engine.advance(id)
            }
            assertThat(setup.run(waiting)).containsEntry("version", first).containsEntry("outcome", "old")
            assertThat(setup.run(later)).containsEntry("version", first + 1).containsEntry("outcome", "new")
        }

        @Test
        fun `a published version cannot be changed or deleted`() {
            setup.publish(example("software-approval-box"))
            assertThatThrownBy { setup.jdbc.update("UPDATE flow_version SET files = '{}'") }.hasMessageContaining("cannot be changed")
            assertThatThrownBy { setup.jdbc.update("DELETE FROM flow_version") }.hasMessageContaining("cannot be changed")
        }
    }

    private companion object {
        val dataSource = TestServer.migrated(TestServer.newDatabase())
    }
}
