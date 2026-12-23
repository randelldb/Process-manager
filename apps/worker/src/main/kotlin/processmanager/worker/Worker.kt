package processmanager.worker

import org.slf4j.LoggerFactory
import org.springframework.context.SmartLifecycle
import processmanager.engine.Engine
import processmanager.store.PgRunStore
import java.time.Duration
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/** Looks for runs that are ready and for deadlines that have passed, for as long as the application runs. */
class Worker(private val engine: Engine, private val runs: PgRunStore, private val settings: WorkerSettings) : SmartLifecycle {
    private val log = LoggerFactory.getLogger(javaClass)
    private var stopping = CountDownLatch(1)
    private var threads = emptyList<Thread>()

    override fun start() {
        stopping = CountDownLatch(1)
        threads = List(settings.concurrency) { loop("runs-$it") { engine.advance() != null } } +
            loop("deadlines") { runs.passedDeadlines().count(runs::expireWait) > 0 }
    }

    /** Repeats the work, and rests when there was nothing to do or something went wrong. */
    private fun loop(name: String, work: () -> Boolean): Thread = Thread.ofVirtual().name(name).start {
        while (stopping.count > 0) {
            val didSomething = try {
                work()
            } catch (error: Exception) {
                // The lease of the run ends by itself, and then a worker takes the run again.
                log.error("Unexpected error in {}", name, error)
                false
            }
            if (!didSomething) stopping.await(settings.poll.toMillis(), TimeUnit.MILLISECONDS)
        }
    }

    /** Lets the steps in progress finish. What takes too long is picked up again after its lease ends. */
    override fun stop() {
        stopping.countDown()
        val limit = System.nanoTime() + GRACE.toNanos()
        threads.forEach { it.join(Duration.ofNanos(maxOf(1, limit - System.nanoTime()))) }
        threads = emptyList()
    }

    override fun isRunning() = threads.isNotEmpty()

    private companion object {
        val GRACE: Duration = Duration.ofSeconds(25)
    }
}
