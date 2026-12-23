package processmanager.engine

import processmanager.flow.FlowFiles
import tools.jackson.databind.JsonNode
import tools.jackson.databind.node.ObjectNode

/**
 * The outside world as the engine sees it. The engine has no network code of its own.
 *
 * Every call may block and may throw. An exception means "it may have happened", unless it
 * is NotPerformed. The engine never repeats a call that may have happened, except when the
 * flow marks the step as retry_safe or an operator asks for it. When a call takes too long,
 * its thread is interrupted.
 */
class Ports(
    val model: ModelClient,
    val scripts: ScriptRunner,
    val mail: MailSender,
    val actions: ActionCaller,
    val tools: ToolCaller,
)

/** Throw this only when it is certain that the call had no effect. */
class NotPerformed(message: String) : RuntimeException(message)

/** The key is the same for every repeat of a call. */
data class CallContext(val step: String, val visit: Int, val key: String)

/** Whether an earlier call with the same key took effect. */
sealed interface Lookup<out T> {
    data class Done<T>(val result: T) : Lookup<T>
    data object NotDone : Lookup<Nothing>
    data object Unknown : Lookup<Nothing>
}

data class ScriptCall(
    val path: String,
    val files: FlowFiles,
    val input: JsonNode,
    /** Names only. The runner looks up the values. */
    val secrets: List<String> = emptyList(),
    val network: List<String> = emptyList(),
)

fun interface ScriptRunner {
    fun run(call: ScriptCall, context: CallContext): JsonNode
}

data class OutgoingReply(val to: String, val subject: String, val body: String, val inReplyTo: String)

interface MailSender {
    /** Sends the reply and returns its Message-ID. */
    fun reply(mail: OutgoingReply, context: CallContext): String

    /** Looks for a sent email by its key, for example in the Sent folder. Returns its Message-ID. */
    fun lookup(context: CallContext): Lookup<String> = Lookup.Unknown
}

interface ActionCaller {
    fun call(action: String, input: ObjectNode, context: CallContext): JsonNode
    fun lookup(action: String, context: CallContext): Lookup<JsonNode> = Lookup.Unknown
}

fun interface ToolCaller {
    fun call(tool: String, input: JsonNode, context: CallContext): JsonNode
}

data class ToolCall(val id: String, val name: String, val input: JsonNode)

data class ToolSpec(val name: String, val description: String, val inputSchema: JsonNode)

/** The complete content of a model request. Nothing else may be sent along. */
data class ModelRequest(
    /** The model that the step names, as provider/model-name, or null for the default. */
    val model: String?,
    val instructions: String,
    val input: JsonNode,
    val tools: List<ToolSpec>,
    val outputSchema: JsonNode,
    /** What happened earlier in this same step. */
    val transcript: List<Turn>,
)

sealed interface Turn {
    data class Calls(val calls: List<ToolCall>) : Turn
    data class Result(val callId: String, val tool: String, val ok: Boolean, val content: JsonNode) : Turn
    data class Output(val output: JsonNode) : Turn
    data class Correction(val message: String) : Turn
}

sealed interface ModelReply {
    val model: String
    val tokens: Long

    data class Calls(override val model: String, override val tokens: Long, val calls: List<ToolCall>) : ModelReply
    data class Output(override val model: String, override val tokens: Long, val output: JsonNode) : ModelReply
}

fun interface ModelClient {
    /** Asks the model for one reply. It never runs a tool: the engine checks and runs each call. */
    fun respond(request: ModelRequest, context: CallContext): ModelReply
}

/** Ports for an installation where nothing is connected yet. Every call fails and says so. */
fun unconnectedPorts(): Ports {
    fun refuse(what: String): Nothing = throw NotPerformed("No $what is connected")
    return Ports(
        model = { _, _ -> refuse("AI provider") },
        scripts = { _, _ -> refuse("script runner") },
        mail = object : MailSender {
            override fun reply(mail: OutgoingReply, context: CallContext) = refuse("mailbox")
        },
        actions = object : ActionCaller {
            override fun call(action: String, input: ObjectNode, context: CallContext) = refuse("connector")
        },
        tools = { _, _, _ -> refuse("MCP server") },
    )
}
