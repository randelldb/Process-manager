package processmanager.worker

import org.springframework.boot.autoconfigure.SpringBootApplication
import org.springframework.boot.context.properties.ConfigurationProperties
import org.springframework.boot.context.properties.EnableConfigurationProperties
import org.springframework.boot.runApplication
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Fallback
import processmanager.engine.Engine
import processmanager.engine.Ports
import processmanager.engine.unconnectedPorts
import processmanager.store.Database
import processmanager.store.FlowStore
import processmanager.store.PgRunStore
import java.net.InetAddress
import java.time.Duration
import javax.sql.DataSource

@ConfigurationProperties("process-manager.worker")
data class WorkerSettings(
    /** How long a worker keeps a run without a sign of life. */
    val lease: Duration = Duration.ofMinutes(1),
    /** How many runs this worker handles at the same time. */
    val concurrency: Int = 5,
    /** How long to wait before looking for work again when there was none. */
    val poll: Duration = Duration.ofMillis(500),
)

@SpringBootApplication
@EnableConfigurationProperties(WorkerSettings::class)
class WorkerApplication {
    @Bean
    fun database(dataSource: DataSource) = Database(dataSource)

    @Bean
    fun flowStore(database: Database) = FlowStore(database)

    @Bean
    fun runStore(database: Database, flows: FlowStore, settings: WorkerSettings) = PgRunStore(database, flows,
        settings.lease, "${InetAddress.getLocalHost().hostName}/${ProcessHandle.current().pid()}")

    /**
     * Mailboxes, AI providers and other connections do not exist yet, so a step that needs one
     * goes to a person. Tests and the demo bring their own ports.
     */
    @Bean
    @Fallback
    fun ports(): Ports = unconnectedPorts()

    @Bean
    fun engine(runs: PgRunStore, ports: Ports) = Engine(runs, ports)

    @Bean
    fun worker(engine: Engine, runs: PgRunStore, settings: WorkerSettings) = Worker(engine, runs, settings)
}

fun main(args: Array<String>) {
    runApplication<WorkerApplication>(*args)
}
