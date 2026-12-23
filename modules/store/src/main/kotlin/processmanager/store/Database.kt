package processmanager.store

import org.springframework.jdbc.core.simple.JdbcClient
import org.springframework.jdbc.support.JdbcTransactionManager
import org.springframework.transaction.support.TransactionTemplate
import processmanager.flow.json
import java.sql.ResultSet
import java.sql.Timestamp
import java.time.Instant
import javax.sql.DataSource

/** Short names for the few things that the stores do with the database. */
class Database(dataSource: DataSource) {
    private val client = JdbcClient.create(dataSource)
    private val transactions = TransactionTemplate(JdbcTransactionManager(dataSource))

    fun <T> transaction(work: () -> T): T {
        var result: Result<T>? = null
        transactions.executeWithoutResult { result = Result.success(work()) }
        return result!!.getOrThrow()
    }

    /** Runs a statement and returns the number of changed rows. Write JSON values as CAST(:name AS jsonb). */
    fun update(sql: String, vararg values: Pair<String, Any?>): Int = statement(sql, values).update()

    fun <T : Any> list(sql: String, vararg values: Pair<String, Any?>, read: (ResultSet) -> T): List<T> =
        statement(sql, values).query { row, _ -> read(row) }.list()

    fun <T : Any> first(sql: String, vararg values: Pair<String, Any?>, read: (ResultSet) -> T): T? =
        list(sql, *values, read = read).firstOrNull()

    private fun statement(sql: String, values: Array<out Pair<String, Any?>>) =
        client.sql(sql).params(values.associate { (name, value) ->
            name to if (value is Instant) Timestamp.from(value) else value
        })

    /** Records who did something. The table refuses later changes. */
    fun audit(person: String, action: String, subject: String, details: Map<String, String> = emptyMap()) {
        require(person.isNotBlank()) { "$action needs the name of the person who does it" }
        update("INSERT INTO audit_event (person, action, subject, details) VALUES (:person, :action, :subject, CAST(:details AS jsonb))",
            "person" to person, "action" to action, "subject" to subject, "details" to toJson(details))
    }
}

internal fun toJson(value: Any?): String? = value?.let(json::writeValueAsString)
