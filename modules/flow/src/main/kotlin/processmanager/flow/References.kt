package processmanager.flow

import tools.jackson.databind.JsonNode
import tools.jackson.databind.node.JsonNodeFactory

sealed interface Reference {
    /** $.trigger, $.run or $.replies */
    data class Root(val name: String, val path: List<String>) : Reference
    data class Output(val step: String, val path: List<String>) : Reference
    data class Visits(val step: String) : Reference
}

/** The values that references can reach. Nothing else about a run is visible to a step. */
data class Scope(
    val roots: Map<String, JsonNode>,
    val outputs: Map<String, JsonNode>,
    val visits: Map<String, Int>,
)

class BadReference(message: String) : RuntimeException(message)

fun isReference(value: JsonNode?): Boolean = value != null && value.isString && value.stringValue().startsWith("$.")

private val ROOTS = setOf("trigger", "run", "replies")
private val PART = Regex("[A-Za-z0-9_-]+")

fun parseReference(text: String): Reference {
    val parts = text.split('.')
    if (parts[0] != "$" || parts.size < 2 || !parts.drop(1).all(PART::matches)) {
        throw BadReference("\"$text\" is not a valid reference")
    }
    val rest = parts.drop(2)
    return when {
        parts[1] in ROOTS -> Reference.Root(parts[1], rest)
        parts[1] == "steps" && rest.size >= 2 && rest[1] == "output" -> Reference.Output(rest[0], rest.drop(2))
        parts[1] == "visits" && rest.size == 1 -> Reference.Visits(rest[0])
        else -> throw BadReference(
            "\"$text\" must start with \$.trigger, \$.steps.<name>.output, \$.replies, \$.visits.<name> or \$.run")
    }
}

fun resolveReference(text: String, scope: Scope): JsonNode = when (val reference = parseReference(text)) {
    is Reference.Visits -> jsonOf(scope.visits[reference.step] ?: 0)
    is Reference.Root -> scope.roots.getValue(reference.name).atPath(reference.path)
    is Reference.Output -> scope.outputs[reference.step]?.atPath(reference.path)
        ?: throw BadReference("\"$text\" has no value, because step \"${reference.step}\" has no output yet")
}

/** Replaces every reference inside a value, at any depth. */
fun resolveValue(value: JsonNode, scope: Scope): JsonNode = when {
    isReference(value) -> resolveReference(value.stringValue(), scope)
    value.isArray -> JsonNodeFactory.instance.arrayNode().also { copy ->
        value.values().forEach { copy.add(resolveValue(it, scope)) }
    }
    value.isObject -> JsonNodeFactory.instance.objectNode().also { copy ->
        value.properties().forEach { (name, item) -> copy.set(name, resolveValue(item, scope)) }
    }
    else -> value
}

fun findReferences(value: JsonNode): List<String> = when {
    isReference(value) -> listOf(value.stringValue())
    value.isContainer -> value.values().flatMap(::findReferences)
    else -> emptyList()
}
