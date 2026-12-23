package processmanager.flow

import tools.jackson.databind.JsonNode
import tools.jackson.databind.node.ObjectNode

private val PLACEHOLDER = Regex("""\{\{\s*([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)\s*}}""")

class TemplateError(message: String) : RuntimeException(message)

/** The fields that a template uses, each as a path. Throws when a placeholder is malformed. */
fun templateFields(template: String): List<List<String>> {
    val rest = PLACEHOLDER.replace(template, "")
    if ("{{" in rest || "}}" in rest) {
        throw TemplateError("contains a placeholder that is not written as {{ name }} or {{ name.field }}")
    }
    return PLACEHOLDER.findAll(template).map { it.groupValues[1].split('.') }.toList()
}

/**
 * Fills in {{ name.field }} placeholders. Templates have no logic. An empty value is
 * an error, because a half-filled email should reach an operator and not the sender.
 */
fun renderTemplate(template: String, values: ObjectNode): String {
    templateFields(template)
    return PLACEHOLDER.replace(template) { match ->
        val name = match.groupValues[1]
        asText(values.atPath(name.split('.'))) ?: throw TemplateError("the template field \"$name\" has no text value")
    }
}

private fun asText(value: JsonNode): String? = when {
    value.isString -> value.stringValue()
    value.isNumber || value.isBoolean -> value.asString()
    value.isArray && !value.isEmpty -> value.values().map { asText(it) ?: return null }.joinToString(", ")
    else -> null
}
