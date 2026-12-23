package processmanager.flow

import tools.jackson.databind.JsonNode
import tools.jackson.databind.PropertyNamingStrategies.SnakeCaseStrategy
import tools.jackson.databind.annotation.JsonNaming
import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.Path
import java.security.MessageDigest
import kotlin.io.path.invariantSeparatorsPathString
import kotlin.io.path.readBytes
import kotlin.io.path.relativeTo

/** All files of a flow, by their path inside the package. */
typealias FlowFiles = Map<String, String>

/** A skill. Its name is also the name of its folder. */
data class Skill(val name: String, val description: String, val body: String)

/** A flow whose files have passed validation. */
data class Flow(
    val definition: FlowDefinition,
    val files: FlowFiles,
    val skills: Map<String, Skill>,
    val tests: List<FlowTest>,
) {
    fun step(name: String): Step = definition.steps.getValue(name)
}

/** A sample in the tests/ folder of a flow: what comes in, what the outside world answers, and the expected path. */
data class FlowTest(
    val name: String,
    val email: Mail? = null,
    val input: JsonNode? = null,
    /** Answers of the model, per step and per visit. */
    val model: Map<String, List<ModelAnswer>> = emptyMap(),
    /** Outputs of script steps, per step and per visit. */
    val scripts: Map<String, List<JsonNode>> = emptyMap(),
    /** Outputs of actions other than email.reply, per step and per visit. */
    val actions: Map<String, List<JsonNode>> = emptyMap(),
    /** What happens each time the run waits, in order. */
    val events: List<Event> = emptyList(),
    val expect: Expectation,
) {
    data class Mail(val from: String, val subject: String, val text: String)

    @JsonNaming(SnakeCaseStrategy::class)
    data class ModelAnswer(val openSkills: List<String> = emptyList(), val output: JsonNode? = null, val noSkill: String? = null)

    /** Exactly one of these is given. */
    data class Event(val reply: String? = null, val decide: String? = null, val event: JsonNode? = null, val timeout: Boolean = false)

    /** Without an outcome, the test expects that a person must look at the run. */
    data class Expectation(val path: List<String>, val outcome: String? = null)
}

fun checksum(files: FlowFiles): String {
    val sorted = files.toSortedMap().map { (path, text) -> listOf(path, text) }
    return MessageDigest.getInstance("SHA-256").digest(json.writeValueAsBytes(sorted)).toHexString()
}

/** Reads a flow folder. Links are refused, so a package cannot pull in files from outside it. */
fun readFlowFolder(folder: Path): FlowFiles = Files.walk(folder).use { paths ->
    paths.toList().filter { !Files.isDirectory(it, LinkOption.NOFOLLOW_LINKS) }.associate { file ->
        val path = file.relativeTo(folder).invariantSeparatorsPathString
        require(Files.isRegularFile(file, LinkOption.NOFOLLOW_LINKS)) {
            "$path is a link or a special file, which a flow cannot contain"
        }
        path to decode(path, file.readBytes())
    }
}

private fun decode(path: String, bytes: ByteArray): String {
    val text = try {
        Charsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(bytes)).toString()
    } catch (_: CharacterCodingException) {
        null
    }
    return requireNotNull(text?.takeIf { '\u0000' !in it }) { "$path is not a UTF-8 text file" }
}
