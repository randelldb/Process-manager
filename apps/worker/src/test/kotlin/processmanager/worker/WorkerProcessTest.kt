package processmanager.worker

import org.assertj.core.api.Assertions.assertThat
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import org.springframework.boot.SpringApplication
import org.springframework.context.ConfigurableApplicationContext
import org.springframework.context.support.GenericApplicationContext
import org.springframework.context.ApplicationContextInitializer
import processmanager.engine.*
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.StandardOpenOption.APPEND
import java.nio.file.StandardOpenOption.CREATE
import java.time.Duration
import java.util.concurrent.TimeUnit
import java.util.function.Supplier

private fun settings(url: String, user: String, password: String, lease: String) = mapOf(
    "spring.datasource.url" to url, "spring.datasource.username" to user, "spring.datasource.password" to password,
    "process-manager.worker.lease" to lease, "process-manager.worker.poll" to "100ms")

/** Starts the real application, with its own database pool and migrations. */
private fun startApplication(ports: Ports, settings: Map<String, String>): ConfigurableApplicationContext =
    SpringApplication(WorkerApplication::class.java).apply {
        setDefaultProperties(settings)
        addInitializers(ApplicationContextInitializer<GenericApplicationContext> { context ->
            context.registerBean("fakePorts", Ports::class.java, Supplier { ports })
        })
    }.run()

private fun mailOnly(mail: MailSender) = unconnectedPorts().let { Ports(it.model, it.scripts, mail, it.actions, it.tools) }

/** A worker that sends an email, never hears back, and waits to be killed. */
object SlowWorker {
    @JvmStatic
    fun main(args: Array<String>) {
        val (url, user, password, outbox) = args
        startApplication(mailOnly(object : MailSender {
            override fun reply(mail: OutgoingReply, context: CallContext): String {
                Files.writeString(Path.of(outbox), context.key + "\n", CREATE, APPEND)
                Thread.sleep(Long.MAX_VALUE)
                error("Never reached")
            }
        }), settings(url, user, password, lease = "2s"))
    }
}

class WorkerProcessTest {
    private val url = TestServer.newDatabase()
    private fun start(ports: Ports) = startApplication(ports, settings(url, TestServer.user, TestServer.password, lease = "2s"))

    private fun eventually(limit: Duration = Duration.ofSeconds(40), check: () -> Boolean) {
        val end = System.nanoTime() + limit.toNanos()
        while (!check()) {
            check(System.nanoTime() < end) { "It did not happen within $limit" }
            Thread.sleep(100)
        }
    }

    @Test
    fun `the application carries a run through a wait and its deadline`() {
        val world = World()
        start(world.ports).use {
            val setup = Setup(TestServer.dataSource(url))
            setup.publish(flow("""
  first: { type: action, action: ledger.book, next: pause }
  pause: { type: wait, for: email_reply, from: $.trigger.email.from, timeout: PT1S, next: done, on_timeout: late }
  late: { type: end, outcome: late }"""))
            val id = setup.start()
            eventually { setup.state(id) == "completed" }
            assertThat(setup.run(id)["outcome"]).isEqualTo("late")
            assertThat(world.actions).hasSize(1)
        }
    }

    @Test
    fun `after kill -9 in the middle of sending, another worker finishes without a second email`(@TempDir folder: Path) {
        val setup = Setup(TestServer.migrated(url))
        setup.publish(flow("  first: { type: action, action: email.reply, input: { template: templates/hello.md }, next: done }"))
        val id = setup.start()
        val outbox = folder.resolve("sent.txt")
        val slow = ProcessBuilder(Path.of(System.getProperty("java.home"), "bin", "java").toString(), "-cp",
            System.getProperty("java.class.path"), SlowWorker::class.java.name, url, TestServer.user, TestServer.password, outbox.toString())
            .redirectErrorStream(true).redirectOutput(folder.resolve("worker.log").toFile()).start()
        try {
            eventually { Files.exists(outbox) && Files.size(outbox) > 0 }
        } finally {
            slow.destroyForcibly().waitFor(10, TimeUnit.SECONDS)
        }

        var secondEmails = 0
        start(mailOnly(object : MailSender {
            override fun reply(mail: OutgoingReply, context: CallContext) = "<second@fake>".also { secondEmails += 1 }
            override fun lookup(context: CallContext): Lookup<String> =
                if (context.key in Files.readAllLines(outbox)) Lookup.Done("<first@fake>") else Lookup.NotDone
        })).use { eventually { setup.state(id) == "completed" } }
        assertThat(secondEmails).isZero()
        assertThat(setup.steps(id).map { "${it["step"]} ${it["attempt"]} ${it["status"]}" })
            .containsExactly("first 1 interrupted", "first 2 succeeded", "done 1 succeeded")
    }
}
