package processmanager.store

import processmanager.engine.NotPossible
import processmanager.engine.checkFlow
import processmanager.flow.*
import tools.jackson.module.kotlin.readValue
import java.util.concurrent.ConcurrentHashMap

sealed interface Publication {
    data class Published(val version: Int) : Publication
    data class Refused(val problems: List<Problem>) : Publication
}

class FlowStore(private val database: Database) {
    /** Published versions never change, so they can be kept in memory. */
    private val cache = ConcurrentHashMap<Pair<String, Int>, Flow>()

    /** Publishes a new version. New runs use it, and runs that already started keep their own version. */
    fun publish(files: FlowFiles, person: String, catalog: Catalog): Publication {
        val flow = when (val check = checkFlow(files, catalog)) {
            is Validation.Invalid -> return Publication.Refused(check.problems)
            is Validation.Valid -> check.flow
        }
        val (key, name) = flow.definition
        val version = database.transaction {
            // The row lock makes two people who publish at the same moment get two versions.
            val next = database.first(
                """INSERT INTO flow (key, name, current_version) VALUES (:key, :name, 1)
                   ON CONFLICT (key) DO UPDATE SET name = excluded.name, current_version = flow.current_version + 1
                   RETURNING current_version""", "key" to key, "name" to name) { it.getInt(1) }!!
            database.update(
                """INSERT INTO flow_version (flow_key, version, files, checksum, published_by)
                   VALUES (:key, :version, CAST(:files AS jsonb), :checksum, :person)""",
                "key" to key, "version" to next, "files" to toJson(files), "checksum" to checksum(files), "person" to person)
            database.audit(person, "flow.publish", "$key@$next")
            next
        }
        return Publication.Published(version)
    }

    fun currentVersion(key: String): Int =
        database.first("SELECT current_version FROM flow WHERE key = :key", "key" to key) { it.getInt(1) }
            ?: throw NotPossible("There is no flow \"$key\"")

    fun current(key: String): Flow = load(key, currentVersion(key))

    fun load(key: String, version: Int): Flow = cache[key to version] ?: run {
        val (files, storedChecksum) = database.first(
            "SELECT files, checksum FROM flow_version WHERE flow_key = :key AND version = :version",
            "key" to key, "version" to version) { json.readValue<FlowFiles>(it.getString(1)) to it.getString(2) }
            ?: throw NotPossible("There is no version $version of the flow \"$key\"")
        check(checksum(files) == storedChecksum) { "The files of $key@$version do not match their checksum" }
        // The catalog was checked on publication. A connection that is gone since then fails at its own step.
        val validation = validateFlow(files, catalog = null)
        check(validation is Validation.Valid) { "$key@$version cannot be read: ${(validation as Validation.Invalid).problems}" }
        if (cache.size >= 200) cache.clear()
        cache[key to version] = validation.flow
        validation.flow
    }
}
