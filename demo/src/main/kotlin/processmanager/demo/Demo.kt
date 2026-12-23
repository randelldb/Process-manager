package processmanager.demo

import org.springframework.boot.builder.SpringApplicationBuilder
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Configuration
import org.springframework.jdbc.core.JdbcTemplate
import processmanager.engine.*
import processmanager.flow.*
import processmanager.store.FlowStore
import processmanager.store.Person
import processmanager.store.PgRunStore
import processmanager.store.Publication
import processmanager.worker.WorkerApplication
import tools.jackson.databind.JsonNode
import java.nio.file.Path
import java.time.Instant
import java.util.UUID

/**
 * Shows the engine at work with both example flows. The mailbox, the model and the scripts
 * are fakes with fixed answers. The database, the worker and the engine are real.
 */
fun main() {
    // The addresses of compose.yaml. Environment variables such as SPRING_DATASOURCE_URL go first.
    val context = SpringApplicationBuilder(WorkerApplication::class.java, FakeWorld::class.java)
        .properties("spring.datasource.url=jdbc:postgresql://localhost:5432/postgres", "spring.datasource.username=postgres",
            "spring.datasource.password=postgres", "spring.main.banner-mode=off", "logging.level.root=warn",
            "process-manager.worker.poll=100ms")
        .run()
    context.use {
        Demo(it.getBean(FlowStore::class.java), it.getBean(PgRunStore::class.java), it.getBean(JdbcTemplate::class.java)).show()
    }
}

@Configuration
class FakeWorld {
    @Bean
    fun fakePorts(): Ports {
        val nothing = unconnectedPorts()
        return Ports(
            model = { request, _ -> answer(request) },
            scripts = { _, _ -> jsonObject("status" to "unknown") },
            mail = object : MailSender {
                override fun reply(mail: OutgoingReply, context: CallContext): String {
                    println("      email to ${mail.to} | ${mail.subject} | ${mail.body.trim().lines().first()}")
                    return "<${context.key}@example.com>"
                }
            },
            actions = nothing.actions,
            tools = nothing.tools,
        )
    }

    private fun answer(request: ModelRequest): ModelReply {
        fun call(name: String, field: String, value: String) =
            ModelReply.Calls("fake/model", 100, listOf(ToolCall("1", name, jsonObject(field to value))))
        fun output(vararg fields: Pair<String, Any?>) = ModelReply.Output("fake/model", 100, jsonObject(*fields))

        val texts = (listOf(request.input.path("email")) + request.input.path("replies").values()).map { it.path("text").asString() }
        if (request.tools.any { it.name == OPEN_SKILL }) return when {
            "Drawboard" !in texts.first() -> call(NO_SKILL_FITS, "reason", "Not about software")
            request.transcript.isEmpty() -> call(OPEN_SKILL, "name", "extra-licences")
            else -> output("text" to "We noted your request for 2 extra Drawboard licences.")
        }
        val purpose = if (texts.any { "drawing" in it }) "Drawing" else null
        return output("software_name" to "Drawboard", "supplier" to null, "purpose" to purpose, "number_of_users" to 3,
            "missing" to if (purpose == null) listOf("purpose") else emptyList<String>())
    }
}

private class Demo(private val flows: FlowStore, private val runs: PgRunStore, private val jdbc: JdbcTemplate) {
    fun show() {
        for (name in listOf("software-approval-box", "software-approval")) {
            val result = flows.publish(readFlowFolder(Path.of("examples", name)), "demo", Catalog(secrets = setOf("CATALOGUE_TOKEN")))
            check(result is Publication.Published) { result.toString() }
            println("Published $name, version ${result.version}")
        }
        start("1. The model picks a skill from the box", "software-approval-box", "Can we have 2 extra Drawboard licences?")
        start("2. No skill fits, so a person gets it", "software-approval-box", "Can I have a new chair?")
        val run = start("3. A fixed flow asks for what is missing", "software-approval", "May the three of us use Drawboard?")

        println("   reply from sam@example.com: \"We use it for drawing.\"")
        runs.acceptReply(run.id, email("We use it for drawing."))
        run.follow()
        println("   ann decides: approved")
        val approval = jdbc.queryForObject("SELECT id FROM wait WHERE run_id = CAST(? AS uuid) AND state = 'open'", String::class.java, run.id)!!
        runs.decide(approval, Person("ann", setOf("software-approvers")), "approved")
        run.follow()
    }

    private fun email(text: String) = Email("<${UUID.randomUUID()}@example.com>", "sam@example.com",
        listOf("software@example.com"), "Drawboard", text, Instant.now().toString())

    private fun start(title: String, flow: String, text: String): FollowedRun {
        println("\n$title\n   email from sam@example.com: \"$text\"")
        return FollowedRun(runs.startFromEmail(flow, email(text)).runId).also { it.follow() }
    }

    private inner class FollowedRun(val id: String) {
        private var shown = 0L

        /** Waits until the run stops moving, and prints the steps that were not printed yet. */
        fun follow() {
            val moving = setOf("queued", "running")
            var run: Map<String, Any?>
            do {
                Thread.sleep(100)
                run = jdbc.queryForMap("SELECT state, outcome, attention FROM run WHERE id = CAST(? AS uuid)", id)
            } while (run["state"] in moving)
            jdbc.query("SELECT id, step, status, skills FROM step_run WHERE run_id = CAST(? AS uuid) AND id > ? ORDER BY id", { row ->
                shown = row.getLong("id")
                val skills = row.getString("skills")?.let { json.readTree(it).values().map(JsonNode::stringValue) }.orEmpty()
                println("   ${row.getString("step")} (${row.getString("status")})" +
                    if (skills.isEmpty()) "" else " with skill ${skills.joinToString()}")
            }, id, shown)
            println("   => " + listOfNotNull(run["state"], run["outcome"], run["attention"]).joinToString(": "))
        }
    }
}
