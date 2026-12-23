package processmanager.model

import org.springframework.ai.chat.messages.AssistantMessage
import org.springframework.ai.chat.messages.Message
import org.springframework.ai.chat.messages.SystemMessage
import org.springframework.ai.chat.messages.ToolResponseMessage
import org.springframework.ai.chat.messages.UserMessage
import org.springframework.ai.chat.metadata.FinishReasonCategory
import org.springframework.ai.chat.model.ChatModel
import org.springframework.ai.chat.prompt.Prompt
import org.springframework.ai.model.tool.ToolCallingChatOptions
import org.springframework.ai.tool.ToolCallback
import org.springframework.ai.tool.definition.ToolDefinition
import processmanager.engine.CallContext
import processmanager.engine.ModelClient
import processmanager.engine.ModelReply
import processmanager.engine.ModelRequest
import processmanager.engine.ToolCall
import processmanager.engine.ToolSpec
import processmanager.engine.Turn
import processmanager.flow.json
import processmanager.flow.jsonOf
import tools.jackson.core.JacksonException
import tools.jackson.databind.JsonNode

/**
 * Sends model requests of the engine to one AI provider through Spring AI.
 *
 * It calls the ChatModel directly, and not a ChatClient, because a ChatClient runs tools by
 * itself. Here the tools are only described to the model. The engine checks and runs each call.
 */
class SpringAiModelClient(
    private val chatModel: ChatModel,
    /** The model for steps that do not name one. */
    private val defaultModel: String,
) : ModelClient {

    override fun respond(request: ModelRequest, context: CallContext): ModelReply {
        val names = ToolNames(request.tools)
        val options = ToolCallingChatOptions.builder()
            .model(request.model?.substringAfter('/') ?: defaultModel)
            .toolCallbacks(request.tools.map { DescribedTool(names.toProvider(it.name), it) })
            .build()
        val response = chatModel.call(Prompt(messages(request, names), options))
        val generation = checkNotNull(response.result) { "The model gave no answer" }
        val reason = generation.metadata.finishReasonCategory
        check(reason !in INCOMPLETE) { "The model stopped before its answer was complete ($reason)" }

        val model = response.metadata.model.orEmpty().ifEmpty { options.model!! }
        val tokens = response.metadata.usage.totalTokens.toLong()
        val answer = generation.output
        if (!answer.hasToolCalls()) return ModelReply.Output(model, tokens, readAnswer(answer.text.orEmpty()))
        return ModelReply.Calls(model, tokens, answer.toolCalls.map { call ->
            ToolCall(call.id(), names.toEngine(call.name()), readAnswer(call.arguments().ifBlank { "{}" }))
        })
    }

    private fun messages(request: ModelRequest, names: ToolNames): List<Message> = buildList {
        add(SystemMessage("${request.instructions}\n\nGive the final output as JSON only, without other text. " +
            "It must match this JSON Schema:\n${request.outputSchema}"))
        add(UserMessage("The input of this step, as JSON:\n${request.input}"))
        val results = mutableListOf<ToolResponseMessage.ToolResponse>()
        fun flushResults() {
            // Providers expect the results of one turn together in one message.
            if (results.isNotEmpty()) add(ToolResponseMessage.builder().responses(results.toList()).build())
            results.clear()
        }
        for (turn in request.transcript) {
            if (turn is Turn.Result) {
                val content = json.writeValueAsString(mapOf("ok" to turn.ok, "result" to turn.content))
                results += ToolResponseMessage.ToolResponse(turn.callId, names.toProvider(turn.tool), content)
                continue
            }
            flushResults()
            add(when (turn) {
                is Turn.Calls -> AssistantMessage.builder().content("").toolCalls(turn.calls.map {
                    AssistantMessage.ToolCall(it.id, "function", names.toProvider(it.name), it.input.toString())
                }).build()
                is Turn.Output -> AssistantMessage(turn.output.toString())
                is Turn.Correction -> UserMessage(turn.message)
                is Turn.Result -> error("Handled above")
            })
        }
        flushResults()
    }

    /** Text that is not JSON is passed on as text. It then fails the schema check of the engine. */
    private fun readAnswer(text: String): JsonNode = try {
        json.readTree(FENCE.matchEntire(text.trim())?.groupValues?.get(1) ?: text)
    } catch (_: JacksonException) {
        jsonOf(text)
    }

    private companion object {
        val FENCE = Regex("""```(?:json)?\s*(.*?)\s*```""", RegexOption.DOT_MATCHES_ALL)
        val INCOMPLETE = setOf(FinishReasonCategory.TRUNCATED, FinishReasonCategory.FILTERED)
    }
}

/** Describes a tool to the model. Spring AI may never run it. */
private class DescribedTool(private val providerName: String, private val tool: ToolSpec) : ToolCallback {
    override fun getToolDefinition(): ToolDefinition = ToolDefinition.builder()
        .name(providerName).description(tool.description).inputSchema(tool.inputSchema.toString()).build()

    override fun call(toolInput: String): String = error("Only the engine runs tools, and not Spring AI: ${tool.name}")
}

/** Providers allow only letters, digits, _ and - in the name of a tool, and at most 64 characters. */
private class ToolNames(tools: List<ToolSpec>) {
    private val toProvider = buildMap {
        for (tool in tools) {
            val base = plain(tool.name)
            put(tool.name, generateSequence(1) { it + 1 }
                .map { if (it == 1) base else "${base.take(60)}_$it" }.first { it !in values })
        }
    }
    private val toEngine = toProvider.entries.associate { (engine, provider) -> provider to engine }

    fun toProvider(name: String): String = toProvider[name] ?: plain(name)
    fun toEngine(name: String): String = toEngine[name] ?: name
    private fun plain(name: String) = name.replace(Regex("[^A-Za-z0-9_-]"), "_").takeLast(64)
}
