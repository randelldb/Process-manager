package processmanager.flow

import com.networknt.schema.Schema
import com.networknt.schema.SchemaRegistry
import com.networknt.schema.SpecificationVersion
import com.networknt.schema.dialect.Dialects
import tools.jackson.databind.JsonNode
import java.util.concurrent.ConcurrentHashMap

private val compiled = ConcurrentHashMap<String, Schema>()
private val metaSchema: Schema by lazy {
    SchemaRegistry.withDefaultDialect(SpecificationVersion.DRAFT_2020_12)
        .getSchema(com.networknt.schema.SchemaLocation.of(Dialects.getDraft202012().id))
}

class BadSchema(message: String) : RuntimeException(message)

/** Compiles a JSON Schema (draft 2020-12). Throws BadSchema when the schema itself is wrong. */
fun compileSchema(text: String): Schema = compiled[text] ?: run {
    val node = try {
        json.readTree(text)
    } catch (error: RuntimeException) {
        throw BadSchema(error.message ?: "it is not valid JSON")
    }
    val problems = metaSchema.validate(node)
    if (problems.isNotEmpty()) throw BadSchema(problems.joinToString("; "))
    // A new registry per schema, so that two flows can use the same $id. It loads nothing from outside.
    val registry = SchemaRegistry.withDefaultDialect(SpecificationVersion.DRAFT_2020_12)
    val schema = try {
        registry.getSchema(node).also { it.initializeValidators() }
    } catch (error: RuntimeException) {
        throw BadSchema(error.message ?: error.toString())
    }
    if (compiled.size >= 500) compiled.clear()
    compiled[text] = schema
    schema
}

/** Describes what is wrong with a value, or returns null when it matches the schema. */
fun schemaProblem(schemaText: String, value: JsonNode): String? =
    compileSchema(schemaText).validate(value).takeIf { it.isNotEmpty() }?.joinToString("; ")
