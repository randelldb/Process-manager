package processmanager.flow

import tools.jackson.core.StreamReadFeature
import tools.jackson.databind.JsonNode
import tools.jackson.databind.node.ObjectNode
import tools.jackson.dataformat.yaml.YAMLMapper
import tools.jackson.module.kotlin.treeToValue

/** `at` is the file and the place in it, such as "flow.yaml steps.ask.next". */
data class Problem(val at: String, val message: String) {
    override fun toString() = "$at: $message"
}

/** What this installation offers to flows. email.reply always exists. */
data class Catalog(
    val actions: Set<String> = emptySet(),
    /** MCP tools, written as mcp:<server>/<tool>. */
    val tools: Set<String> = emptySet(),
    val secrets: Set<String> = emptySet(),
    /** Connections that can send events to a waiting run. */
    val connections: Set<String> = emptySet(),
)

sealed interface Validation {
    data class Valid(val flow: Flow) : Validation
    data class Invalid(val problems: List<Problem>) : Validation
}

/**
 * Checks everything about a flow that can be known without running it. Without a
 * catalog, it does not check whether actions, tools, secrets and connections exist.
 */
fun validateFlow(files: FlowFiles, catalog: Catalog?): Validation = Validator(files, catalog).validate()

private val yaml = YAMLMapper.builder().enable(StreamReadFeature.STRICT_DUPLICATE_DETECTION).build()
private val flowSchema = resource("flow.schema.json")
private val testSchema = resource("test.schema.json")

private fun resource(name: String): String =
    checkNotNull(Flow::class.java.getResourceAsStream(name)) { "$name is missing" }.use { it.readBytes().decodeToString() }

private val EMAIL_FIELDS = setOf("from", "to", "subject", "text", "message_id", "received_at")
private val RUN_FIELDS = setOf("id", "flow", "version", "started_at")
private val SKILL_HEADER = Regex("""\A---\r?\n(.*?)\r?\n---(?:\r?\n|\z)(.*)\z""", RegexOption.DOT_MATCHES_ALL)
private val SKILL_FILE = Regex("""skills/([^/]+)/SKILL\.md""")
private val TEST_FILE = Regex("""tests/.+\.ya?ml""")

private class Validator(private val files: FlowFiles, private val catalog: Catalog?) {
    private val problems = mutableListOf<Problem>()
    private fun report(at: String, message: String) { problems += Problem(at, message) }

    fun validate(): Validation {
        for (path in files.keys) {
            if ('\\' in path || path.split('/').any { it.isEmpty() || it == "." || it == ".." }) {
                report(path, "is not a valid path inside a flow")
            }
        }
        val tree = readYaml("flow.yaml", flowSchema) ?: return Validation.Invalid(problems)
        val definition = json.treeToValue<FlowDefinition>(withFullForms(tree))
        val skills = readSkills()
        val tests = files.keys.filter(TEST_FILE::matches).sorted()
            .mapNotNull { path -> readYaml(path, testSchema)?.let { json.treeToValue<FlowTest>(it) } }

        checkGraph(definition)
        for ((name, step) in definition.steps) checkStep(definition, "flow.yaml steps.$name", step, skills)
        (definition.trigger as? ManualTrigger)?.inputSchema?.let { checkSchemaFile(it, "flow.yaml trigger.input_schema") }
        if (problems.isEmpty()) checkReferences(definition, tree)
        return if (problems.isEmpty()) Validation.Valid(Flow(definition, files, skills, tests)) else Validation.Invalid(problems)
    }

    private fun readYaml(path: String, schema: String): JsonNode? {
        val text = files[path] ?: return null.also { report(path, "is missing") }
        val tree = try {
            yaml.readTree(text)
        } catch (error: RuntimeException) {
            report(path, "is not valid YAML: ${error.message}")
            return null
        }
        val errors = compileSchema(schema).validate(tree)
        for (error in errors) {
            val place = error.instanceLocation.toString().trim('/').replace('/', '.')
            report("$path $place".trim(), error.message)
        }
        return tree.takeIf { errors.isEmpty() }
    }

    /** Some fields have a short form: one assignee instead of a list, and a skill without tools as plain text. */
    private fun withFullForms(tree: JsonNode): JsonNode = tree.deepCopy().also { copy ->
        for (step in copy.path("steps").values()) {
            if (step !is ObjectNode) continue
            val assignees = step.get("assignees")
            if (assignees != null && assignees.isString) step.putArray("assignees").add(assignees)
            val skills = step.get("skills") ?: continue
            step.set("skills", jsonOf(skills.values().map { if (it.isString) jsonObject("use" to it) else it }))
        }
    }

    private fun readSkills(): Map<String, Skill> = buildMap {
        for ((path, text) in files) {
            val folder = SKILL_FILE.matchEntire(path)?.groupValues?.get(1) ?: continue
            val match = SKILL_HEADER.find(text)
            val header = try {
                match?.let { yaml.readTree(it.groupValues[1]) }
            } catch (_: RuntimeException) {
                null
            }
            val name = header?.get("name")
            val description = header?.get("description")
            if (name?.isString != true || description?.isString != true) {
                report(path, "must start with a header that has a name and a description")
            } else if (name.stringValue() != folder) {
                report(path, "has the name \"${name.stringValue()}\", which must be the same as its folder \"$folder\"")
            } else {
                put(folder, Skill(folder, description.stringValue(), match!!.groupValues[2].trim()))
            }
        }
    }

    private fun checkGraph(flow: FlowDefinition) {
        val steps = flow.steps
        if (flow.start !in steps) report("flow.yaml start", "names the step \"${flow.start}\", which does not exist")
        val comesFrom = mutableMapOf<String, MutableList<String>>()
        for ((name, step) in steps) {
            for (exit in step.exits()) {
                if (exit.to !in steps) {
                    report("flow.yaml steps.$name.${exit.field}", "names the step \"${exit.to}\", which does not exist")
                }
                comesFrom.getOrPut(exit.to) { mutableListOf() } += name
            }
        }
        val reached = spread(listOf(flow.start)) { name -> steps[name]?.exits().orEmpty().map { it.to } }
        val canEnd = spread(steps.filterValues { it.exits().isEmpty() }.keys) { comesFrom[it].orEmpty() }
        for (name in steps.keys) {
            if (name !in reached) report("flow.yaml steps.$name", "can never be reached")
            else if (name !in canEnd) {
                report("flow.yaml steps.$name", "is in an endless loop: no path from here reaches an end")
            }
        }
    }

    private fun spread(from: Collection<String>, next: (String) -> List<String>): Set<String> {
        val seen = from.toMutableSet()
        val queue = ArrayDeque(from)
        while (queue.isNotEmpty()) queue += next(queue.removeLast()).filter(seen::add)
        return seen
    }

    private fun checkSchemaFile(path: String, at: String) {
        val text = files[path] ?: return report(at, "names the file \"$path\", which does not exist")
        try {
            compileSchema(text)
        } catch (error: BadSchema) {
            report(path, "is not a valid JSON Schema: ${error.message}")
        }
    }

    private fun checkTimeout(at: String, timeout: String?) {
        if (timeout != null && parseDuration(timeout) == null) {
            report("$at.timeout", "must be a duration of at most 366 days without years or months, such as P5D or PT30S")
        }
    }

    private fun checkStep(flow: FlowDefinition, at: String, step: Step, skills: Map<String, Skill>) {
        val fromEmail = flow.trigger is EmailTrigger
        when (step) {
            is AgentStep -> checkAgent(flow, at, step, skills)
            is ScriptStep -> {
                if (!step.run.startsWith("scripts/") || step.run !in files) {
                    report("$at.run", "names the script \"${step.run}\", which does not exist")
                }
                for (secret in step.secrets) {
                    if (catalog != null && secret !in catalog.secrets) {
                        report("$at.secrets", "names the secret \"$secret\", which does not exist")
                    }
                }
                checkTimeout(at, step.timeout)
                step.outputSchema?.let { checkSchemaFile(it, "$at.output_schema") }
            }
            is ActionStep -> {
                if (step.isEmailReply) checkEmailReply(at, step, fromEmail)
                else if (catalog != null && step.action !in catalog.actions) {
                    report("$at.action", "names the action \"${step.action}\", which does not exist")
                }
                checkTimeout(at, step.timeout)
                step.outputSchema?.let { checkSchemaFile(it, "$at.output_schema") }
            }
            is ApprovalStep -> checkTimeout(at, step.timeout)
            is WaitStep -> {
                if (step.`for` == WaitKind.email_reply && !fromEmail) {
                    report("$at.for", "can wait for a reply only in a flow with an email trigger")
                }
                if (catalog != null && step.connection != null && step.connection !in catalog.connections) {
                    report("$at.connection", "names the connection \"${step.connection}\", which does not exist")
                }
                checkTimeout(at, step.timeout)
                step.outputSchema?.let { checkSchemaFile(it, "$at.output_schema") }
            }
            is BranchStep, is HandoffStep, is EndStep -> Unit
        }
    }

    private fun checkAgent(flow: FlowDefinition, at: String, step: AgentStep, skills: Map<String, Skill>) {
        checkSchemaFile(step.outputSchema, "$at.output_schema")
        val seen = mutableMapOf<String, ToolUse>()
        fun checkTool(tool: ToolUse, place: String) {
            val script = tool.scriptPath
            if (if (script != null) script !in files else catalog != null && tool.use !in catalog.tools) {
                report(place, "uses the tool \"${tool.use}\", which does not exist")
            }
            val earlier = seen.put(tool.use, tool)
            if (earlier != null && earlier != tool) {
                report(place, "lists the tool \"${tool.use}\" twice with different settings")
            }
        }
        step.tools.forEachIndexed { index, tool -> checkTool(tool, "$at.tools.$index") }
        step.skills.forEachIndexed { index, skill ->
            if (!skill.use.startsWith("skills/") || skill.name !in skills) {
                report("$at.skills.$index", "uses the skill \"${skill.use}\", which does not exist")
            }
            skill.tools.forEachIndexed { toolIndex, tool -> checkTool(tool, "$at.skills.$index.tools.$toolIndex") }
        }
        if (step.skillChoice == SkillChoice.all) {
            if (step.onNoSkill != null) report("$at.on_no_skill", "has no meaning when skill_choice is all")
        } else if (step.onNoSkill == null) {
            report("$at.on_no_skill", "is required, because this step chooses its skills by request")
        } else {
            val target = flow.steps[step.onNoSkill]
            if (target != null && target !is HandoffStep && target !is ApprovalStep) {
                report("$at.on_no_skill", "must go to a person, so to a handoff or an approval step")
            }
        }
    }

    private fun checkEmailReply(at: String, step: ActionStep, fromEmail: Boolean) {
        if (!fromEmail) report("$at.action", "can reply only in a flow with an email trigger")
        for (field in listOf("to", "cc", "bcc")) {
            if (step.input.has(field)) report("$at.input.$field", "is not allowed: a reply goes only to the original sender")
        }
        val path = step.input.get("template")?.takeIf { it.isString }?.stringValue()
        val template = files[path] ?: return report("$at.input.template", "must name a template file in this flow")
        try {
            for ((root) in templateFields(template)) {
                if (root == "template" || !step.input.has(root)) {
                    report(path!!, "uses \"$root\", which the step does not give it ($at.input)")
                }
            }
        } catch (error: TemplateError) {
            report(path!!, error.message!!)
        }
    }

    /** Checks that each reference names something that exists and that always has a value at that point. */
    private fun checkReferences(flow: FlowDefinition, tree: JsonNode) {
        val available = outputsAlwaysPresent(flow)
        for ((name, step) in flow.steps) {
            val references = findReferences(tree.path("steps").path(name)).toMutableSet()
            if (step is ActionStep && step.isEmailReply) {
                for (field in templateFields(files.getValue(step.input.get("template").stringValue()))) {
                    val source = step.input.get(field[0])
                    if (isReference(source)) references += (listOf(source.stringValue()) + field.drop(1)).joinToString(".")
                }
            }
            for (text in references) {
                val problem = try {
                    problemWith(parseReference(text), flow, available.getValue(name))
                } catch (error: BadReference) {
                    report("flow.yaml steps.$name", error.message!!)
                    continue
                }
                if (problem != null) report("flow.yaml steps.$name", "\"$text\" $problem")
            }
        }
    }

    private fun problemWith(reference: Reference, flow: FlowDefinition, available: Set<String>): String? = when (reference) {
        is Reference.Visits -> if (reference.step in flow.steps) null else "names a step that does not exist"
        is Reference.Root -> {
            val field = reference.path.firstOrNull()
            val expected = if (flow.trigger is EmailTrigger) "email" else "input"
            when {
                reference.name == "run" && field !in RUN_FIELDS -> "names a run field that does not exist"
                reference.name == "trigger" && field != expected -> "must start with \$.trigger.$expected"
                reference.name == "trigger" && expected == "email" && reference.path.size > 1
                    && reference.path[1] !in EMAIL_FIELDS -> "names an email field that does not exist"
                else -> null
            }
        }
        is Reference.Output -> {
            val schema = when (val source = flow.steps[reference.step]) {
                is AgentStep -> source.outputSchema
                is ScriptStep -> source.outputSchema
                is ActionStep -> source.outputSchema
                is WaitStep -> source.outputSchema
                else -> null
            }
            when {
                reference.step !in flow.steps -> "names a step that does not exist"
                reference.step !in available ->
                    "may have no value here, because \"${reference.step}\" has not always given an output before this step"
                schema != null && !schemaAllows(json.readTree(files.getValue(schema)), reference.path) ->
                    "names a field that $schema does not have"
                else -> null
            }
        }
    }

    /** For each step, the steps that have an output on every path that leads to it. */
    private fun outputsAlwaysPresent(flow: FlowDefinition): Map<String, Set<String>> {
        val before = flow.steps.keys.associateWith { if (it == flow.start) mutableSetOf() else flow.steps.keys.toMutableSet() }
        do {
            var changed = false
            for ((name, step) in flow.steps) {
                for (exit in step.exits()) {
                    val after = before.getValue(name).let { if (exit.givesOutput) it + name else it - name }
                    if (before.getValue(exit.to).retainAll(after)) changed = true
                }
            }
        } while (changed)
        return before
    }

    /** False only when the schema is certain to forbid the field. */
    private fun schemaAllows(schema: JsonNode, path: List<String>): Boolean {
        var current = schema
        for (field in path) {
            val properties = current.get("properties")?.takeIf { it.isObject } ?: return true
            current = properties.get(field) ?: return current.get("additionalProperties")?.let { it.isBoolean && !it.booleanValue() } != true
        }
        return true
    }
}
