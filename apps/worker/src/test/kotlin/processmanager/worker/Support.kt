package processmanager.worker

import org.flywaydb.core.Flyway
import org.postgresql.ds.PGSimpleDataSource
import org.springframework.jdbc.core.JdbcTemplate
import org.testcontainers.postgresql.PostgreSQLContainer
import processmanager.engine.*
import processmanager.flow.*
import processmanager.store.*
import tools.jackson.databind.JsonNode
import tools.jackson.databind.node.ObjectNode
import java.nio.file.Path
import java.time.Duration
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList
import javax.sql.DataSource

val PROJECT: Path = generateSequence(Path.of("").toAbsolutePath()) { it.parent }.first { it.resolve("settings.gradle.kts").toFile().exists() }

/** One PostgreSQL server for all tests, with a new database for each test class. */
object TestServer {
    private val server = PostgreSQLContainer("postgres:17-alpine").withCommand("postgres", "-c", "max_connections=300").also { it.start() }
    val user: String = server.username
    val password: String = server.password

    /** Returns the JDBC address of a new, empty database. */
    fun newDatabase(): String {
        val name = "test_" + UUID.randomUUID().toString().replace("-", "")
        JdbcTemplate(dataSource(server.jdbcUrl)).execute("CREATE DATABASE $name")
        return server.jdbcUrl.replace("/${server.databaseName}", "/$name")
    }

    fun dataSource(url: String): DataSource = PGSimpleDataSource().also {
        it.setURL(url)
        it.user = user
        it.password = password
    }

    fun migrated(url: String): DataSource = dataSource(url).also { Flyway.configure().dataSource(it).load().migrate() }
}

val catalog = Catalog(
    actions = setOf("ledger.book"),
    tools = setOf("mcp:register/add_note", "mcp:register/search"),
    secrets = setOf("CATALOGUE_TOKEN"),
    connections = setOf("ledger"),
)

fun example(name: String): FlowFiles = readFlowFolder(PROJECT.resolve("examples").resolve(name))

fun email(text: String = "Hello", from: String = "sam@example.com", subject: String = "Question") = Email(
    "<${UUID.randomUUID()}@example.com>", from, listOf("inbox@example.com"), subject, text, "2026-01-01T09:00:00Z")

/** What the made-up model answers: the names and inputs of tool calls, or an output. */
sealed interface Reply
data class Calls(val calls: List<Pair<String, JsonNode>>) : Reply {
    constructor(name: String, vararg input: Pair<String, Any?>) : this(listOf(name to jsonObject(*input)))
}
data class Output(val output: JsonNode) : Reply {
    constructor(vararg fields: Pair<String, Any?>) : this(jsonObject(*fields))
}

fun open(skill: String) = Calls(OPEN_SKILL, "name" to skill)

/** A made-up outside world. It remembers every action, so tests can see whether one was repeated. */
class World {
    data class Sent(val key: String, val mail: OutgoingReply)

    val sent = CopyOnWriteArrayList<Sent>()
    val actions = CopyOnWriteArrayList<String>()
    val toolCalls = CopyOnWriteArrayList<String>()
    val requests = CopyOnWriteArrayList<ModelRequest>()
    var respond: (ModelRequest) -> Reply = { error("The test has no model") }
    var script: (ScriptCall) -> JsonNode = { jsonObject() }
    var tool: (String) -> JsonNode = { jsonObject() }
    var act: () -> JsonNode = { jsonObject("id" to "booking-1") }

    /** Called after an email was sent or an action was done, to make the answer get lost. */
    var afterAction: () -> Unit = {}

    val ports = Ports(
        model = { request, _ ->
            requests += request
            when (val reply = respond(request)) {
                is Calls -> ModelReply.Calls("fake/model", 10, reply.calls.mapIndexed { index, (name, input) ->
                    ToolCall("${requests.size}-$index", name, input)
                })
                is Output -> ModelReply.Output("fake/model", 10, reply.output)
            }
        },
        scripts = { call, _ -> script(call) },
        mail = object : MailSender {
            override fun reply(mail: OutgoingReply, context: CallContext): String {
                sent += Sent(context.key, mail)
                afterAction()
                return "<${context.key}@fake>"
            }

            override fun lookup(context: CallContext): Lookup<String> =
                if (sent.any { it.key == context.key }) Lookup.Done("<${context.key}@fake>") else Lookup.NotDone
        },
        actions = object : ActionCaller {
            override fun call(action: String, input: ObjectNode, context: CallContext): JsonNode {
                actions += context.key
                afterAction()
                return act()
            }
        },
        tools = { tool, _, _ ->
            toolCalls += tool
            tool(tool)
        },
    )

    fun respondInTurn(vararg replies: Reply) {
        val queue = ArrayDeque(replies.toList())
        respond = { queue.removeFirstOrNull() ?: error("Out of order") }
    }
}

/** The stores and an engine on one database, with a new world. */
class Setup(dataSource: DataSource, lease: Duration = Duration.ofMinutes(1)) {
    val jdbc = JdbcTemplate(dataSource)
    val world = World()
    private val database = Database(dataSource)
    val flows = FlowStore(database)
    val runs = PgRunStore(database, flows, lease)
    val engine = Engine(runs, world.ports)

    fun publish(files: FlowFiles): Int = when (val result = flows.publish(files, "olivia", catalog)) {
        is Publication.Published -> result.version
        is Publication.Refused -> error(result.problems.joinToString("\n"))
    }

    fun start(flow: String = "sample", mail: Email = email()): String = runs.startFromEmail(flow, mail).runId

    fun run(id: String): Map<String, Any?> = jdbc.queryForMap("SELECT * FROM run WHERE id = CAST(? AS uuid)", id)
    fun state(id: String): String = run(id)["state"] as String
    fun data(id: String): JsonNode = json.readTree(run(id)["data"].toString())
    fun steps(id: String): List<Map<String, Any?>> = jdbc.queryForList("SELECT * FROM step_run WHERE run_id = CAST(? AS uuid) ORDER BY id", id)
    fun path(id: String): List<Any?> = steps(id).filter { it["attempt"] == 1 }.map { it["step"] }
    fun openWait(id: String): String = jdbc.queryForObject(
        "SELECT id FROM wait WHERE run_id = CAST(? AS uuid) AND state = 'open'", String::class.java, id)!!

    fun decide(id: String, choice: String, person: Person = Person("ann", setOf("software-approvers"))) =
        runs.decide(openWait(id), person, choice)

    fun passDeadline(id: String) {
        jdbc.update("UPDATE wait SET deadline = now() - interval '1 second' WHERE run_id = CAST(? AS uuid) AND state = 'open'", id)
    }

    /** Makes the deadline pass and handles it. */
    fun timeOut(id: String) {
        passDeadline(id)
        check(runs.expireWait(openWait(id)))
    }

    fun endLease(id: String) {
        jdbc.update("UPDATE run SET lease_until = now() - interval '1 second' WHERE id = CAST(? AS uuid)", id)
    }

    /** Makes a retry delay pass. */
    fun skipDelay(id: String) {
        jdbc.update("UPDATE run SET ready_at = now() WHERE id = CAST(? AS uuid)", id)
    }
}

const val ANY_EMAIL = "trigger: { type: email, description: Anything. }"

/** A small flow for tests. The steps are YAML, and other files can be added. */
fun flow(steps: String, files: FlowFiles = emptyMap(), head: String = ANY_EMAIL, start: String = "first"): FlowFiles = mapOf(
    "flow.yaml" to "key: sample\nname: Sample\n$head\nstart: $start\nsteps:\n$steps\n  done: { type: end, outcome: done }\n",
    "templates/hello.md" to "Hello",
    "scripts/a.py" to "",
    "schemas/number.json" to """{"type":"number"}""",
) + files
