package processmanager.flow

import com.fasterxml.jackson.annotation.JsonSubTypes
import com.fasterxml.jackson.annotation.JsonTypeInfo
import tools.jackson.databind.JsonNode
import tools.jackson.databind.PropertyNamingStrategies.SnakeCaseStrategy
import tools.jackson.databind.annotation.JsonNaming
import tools.jackson.databind.node.JsonNodeFactory
import tools.jackson.databind.node.ObjectNode

/** The content of flow.yaml. Its shape is checked against flow.schema.json before it is read into these classes. */
data class FlowDefinition(
    val key: String,
    val name: String,
    val trigger: Trigger,
    val limits: Limits = Limits(),
    val start: String,
    val steps: Map<String, Step>,
)

@JsonNaming(SnakeCaseStrategy::class)
data class Limits(val maxStepVisits: Int = 30, val maxModelTokens: Long = 100_000)

@JsonTypeInfo(use = JsonTypeInfo.Id.NAME, property = "type")
@JsonSubTypes(
    JsonSubTypes.Type(EmailTrigger::class, name = "email"),
    JsonSubTypes.Type(ManualTrigger::class, name = "manual"),
)
sealed interface Trigger

@JsonNaming(SnakeCaseStrategy::class)
data class EmailTrigger(
    val description: String,
    val notFor: List<String> = emptyList(),
    val rules: List<EmailRule> = emptyList(),
) : Trigger

data class EmailRule(val to: String? = null, val mailbox: String? = null)

@JsonNaming(SnakeCaseStrategy::class)
data class ManualTrigger(val description: String, val inputSchema: String? = null) : Trigger

/** A way out of a step. `givesOutput` tells whether the step has an output when this way is taken. */
data class Exit(val field: String, val to: String, val givesOutput: Boolean = false)

@JsonTypeInfo(use = JsonTypeInfo.Id.NAME, property = "type")
@JsonSubTypes(
    JsonSubTypes.Type(AgentStep::class, name = "agent"),
    JsonSubTypes.Type(ScriptStep::class, name = "script"),
    JsonSubTypes.Type(ActionStep::class, name = "action"),
    JsonSubTypes.Type(ApprovalStep::class, name = "approval"),
    JsonSubTypes.Type(BranchStep::class, name = "branch"),
    JsonSubTypes.Type(WaitStep::class, name = "wait"),
    JsonSubTypes.Type(HandoffStep::class, name = "handoff"),
    JsonSubTypes.Type(EndStep::class, name = "end"),
)
sealed interface Step {
    fun exits(): List<Exit>
}

@JsonNaming(SnakeCaseStrategy::class)
data class AgentStep(
    val input: ObjectNode,
    val skillChoice: SkillChoice = SkillChoice.by_request,
    val skills: List<SkillUse>,
    val tools: List<ToolUse> = emptyList(),
    val maxToolCalls: Int = 10,
    val model: String? = null,
    val outputSchema: String,
    val next: String,
    val onNoSkill: String? = null,
) : Step {
    override fun exits() = listOfNotNull(Exit("next", next, givesOutput = true), onNoSkill?.let { Exit("on_no_skill", it) })
}

@Suppress("EnumEntryName")
enum class SkillChoice { by_request, all }

data class SkillUse(val use: String, val tools: List<ToolUse> = emptyList()) {
    val name get() = use.removePrefix("skills/")
}

@JsonNaming(SnakeCaseStrategy::class)
data class ToolUse(val use: String, val effect: Effect, val maxCalls: Int? = null) {
    /** The file behind a script tool: script:<skill>/<file> is skills/<skill>/scripts/<file>. Null for an MCP tool. */
    val scriptPath: String?
        get() = if (!use.startsWith("script:")) null
        else use.removePrefix("script:").let { "skills/${it.substringBefore('/')}/scripts/${it.substringAfter('/')}" }
}

@Suppress("EnumEntryName")
enum class Effect { read, write }

@JsonNaming(SnakeCaseStrategy::class)
data class ScriptStep(
    val run: String,
    val input: ObjectNode = JsonNodeFactory.instance.objectNode(),
    val secrets: List<String> = emptyList(),
    val network: List<String> = emptyList(),
    val timeout: String = "PT1M",
    val retrySafe: Boolean = false,
    val outputSchema: String? = null,
    val next: String,
) : Step {
    override fun exits() = listOf(Exit("next", next, givesOutput = true))
}

@JsonNaming(SnakeCaseStrategy::class)
data class ActionStep(
    val action: String,
    val input: ObjectNode = JsonNodeFactory.instance.objectNode(),
    val timeout: String = "PT1M",
    val retrySafe: Boolean = false,
    val outputSchema: String? = null,
    val next: String,
) : Step {
    val isEmailReply get() = action == EMAIL_REPLY
    override fun exits() = listOf(Exit("next", next, givesOutput = true))
}

/** The one action that every installation has. */
const val EMAIL_REPLY = "email.reply"

@JsonNaming(SnakeCaseStrategy::class)
data class ApprovalStep(
    val assignees: List<String>,
    val show: ObjectNode = JsonNodeFactory.instance.objectNode(),
    val options: List<String>,
    val timeout: String? = null,
    val next: String,
    val onTimeout: String? = null,
) : Step {
    override fun exits() = listOfNotNull(Exit("next", next, givesOutput = true), onTimeout?.let { Exit("on_timeout", it) })
}

data class BranchStep(val `when`: List<Option>, val `else`: String) : Step {
    data class Option(val `if`: Condition, val next: String)

    override fun exits() =
        `when`.mapIndexed { index, option -> Exit("when.$index.next", option.next) } + Exit("else", `else`)
}

data class Condition(val path: String, val op: Operator, val value: JsonNode? = null)

@Suppress("EnumEntryName")
enum class Operator { eq, neq, `in`, gt, gte, lt, lte, is_empty, not_empty }

@JsonNaming(SnakeCaseStrategy::class)
data class WaitStep(
    val `for`: WaitKind,
    val from: String? = null,
    /** Only for a connection event, as are the next two fields. */
    val connection: String? = null,
    val correlation: String? = null,
    val outputSchema: String? = null,
    val timeout: String,
    val next: String,
    val onTimeout: String,
) : Step {
    override fun exits() = listOf(Exit("next", next, givesOutput = true), Exit("on_timeout", onTimeout))
}

@Suppress("EnumEntryName")
enum class WaitKind { email_reply, connection_event }

data class HandoffStep(val reason: String) : Step {
    override fun exits() = emptyList<Exit>()
}

data class EndStep(val outcome: String) : Step {
    override fun exits() = emptyList<Exit>()
}
