package processmanager.flow

import tools.jackson.databind.JsonNode
import tools.jackson.databind.json.JsonMapper
import tools.jackson.databind.node.JsonNodeFactory
import tools.jackson.databind.node.NullNode
import tools.jackson.databind.node.ObjectNode
import tools.jackson.module.kotlin.kotlinModule

val json: JsonMapper = JsonMapper.builder().addModule(kotlinModule()).build()

fun jsonOf(value: Any?): JsonNode = if (value == null) NullNode.instance else json.valueToTree(value)

fun jsonObject(vararg fields: Pair<String, Any?>): ObjectNode =
    JsonNodeFactory.instance.objectNode().apply { fields.forEach { (name, value) -> set(name, jsonOf(value)) } }

/**
 * Makes JSON from outside fit for PostgreSQL. NUL characters and broken surrogate
 * pairs occur in real mail, and jsonb refuses both.
 */
fun JsonNode.cleaned(): JsonNode = when {
    isString -> jsonOf(stringValue().cleaned())
    isArray -> JsonNodeFactory.instance.arrayNode().also { copy -> values().forEach { copy.add(it.cleaned()) } }
    isObject -> JsonNodeFactory.instance.objectNode().also { copy ->
        properties().forEach { (name, value) -> copy.set(name.cleaned(), value.cleaned()) }
    }
    else -> this
}

fun String.cleaned(): String {
    val text = replace("\u0000", "")
    return if (text.none { it.isSurrogate() }) text else buildString {
        var index = 0
        while (index < text.length) {
            val char = text[index]
            val isPair = char.isHighSurrogate() && index + 1 < text.length && text[index + 1].isLowSurrogate()
            if (isPair) append(char).append(text[++index])
            else append(if (char.isSurrogate()) '\uFFFD' else char)
            index += 1
        }
    }
}

/** Reads a nested field. A field that does not exist is null. */
fun JsonNode.atPath(path: List<String>): JsonNode = path.fold(this) { node, field ->
    val found = if (node.isArray) field.toIntOrNull()?.let(node::get) else node.get(field)
    found ?: NullNode.instance
}

/** Compares by value, so that 1 and 1.0 are equal. */
fun JsonNode.sameAs(other: JsonNode): Boolean = equals({ a, b ->
    if (a.isNumber && b.isNumber) a.decimalValue().compareTo(b.decimalValue()) else if (a == b) 0 else 1
}, other)
