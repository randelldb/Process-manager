package processmanager.model

import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.Test
import org.springframework.ai.chat.messages.AssistantMessage
import org.springframework.ai.chat.messages.MessageType
import org.springframework.ai.chat.messages.ToolResponseMessage
import org.springframework.ai.chat.metadata.ChatGenerationMetadata
import org.springframework.ai.chat.metadata.ChatResponseMetadata
import org.springframework.ai.chat.metadata.DefaultUsage
import org.springframework.ai.chat.model.ChatModel
import org.springframework.ai.chat.model.ChatResponse
import org.springframework.ai.chat.model.Generation
import org.springframework.ai.chat.prompt.Prompt
import org.springframework.ai.model.tool.ToolCallingChatOptions
import processmanager.engine.CallContext
import processmanager.engine.ModelReply
import processmanager.engine.ModelRequest
import processmanager.engine.ToolCall
import processmanager.engine.ToolSpec
import processmanager.engine.Turn
import processmanager.flow.jsonObject
import processmanager.flow.jsonOf

class SpringAiModelClientTest {
    private val prompts = mutableListOf<Prompt>()
    private var answer = AssistantMessage("""{"text":"ok"}""")
    private var finishReason = "stop"
    private val chatModel = object : ChatModel {
        override fun call(prompt: Prompt): ChatResponse {
            prompts += prompt
            val metadata = ChatResponseMetadata.builder().model("exact-model-1").usage(DefaultUsage(30, 12)).build()
            return ChatResponse(listOf(Generation(answer, ChatGenerationMetadata.builder().finishReason(finishReason).build())), metadata)
        }
    }
    private val client = SpringAiModelClient(chatModel, "default-model")
    private val context = CallContext("STEP_NAME", 1, "RUN_KEY")
    private val script = "script:reading/find_it.py"

    private fun request(transcript: List<Turn> = emptyList(), model: String? = null) = ModelRequest(
        model = model,
        instructions = "INSTRUCTIONS",
        input = jsonObject("question" to "What?"),
        tools = listOf(script, "script:reading/find-it.py", "script:reading/find it.py").map { ToolSpec(it, "About $it", jsonObject("type" to "object")) },
        outputSchema = jsonObject("type" to "object"),
        transcript = transcript,
    )

    private fun toolNames(prompt: Prompt) =
        (prompt.options as ToolCallingChatOptions).toolCallbacks!!.map { it.toolDefinition.name() }

    @Test
    fun `sends the request of the engine and nothing else`() {
        val reply = client.respond(request(), context)
        assertThat(reply).isEqualTo(ModelReply.Output("exact-model-1", 42, jsonObject("text" to "ok")))
        val (system, user) = prompts.single().instructions
        assertThat(prompts.single().instructions).hasSize(2)
        assertThat(system.text).startsWith("INSTRUCTIONS").contains("""{"type":"object"}""")
        assertThat(user.text).endsWith("""{"question":"What?"}""")
        assertThat(prompts.single().toString()).doesNotContain("STEP_NAME", "RUN_KEY")
        assertThat(prompts.single().options!!.model).isEqualTo("default-model")
    }

    @Test
    fun `uses the model that the step names`() {
        client.respond(request(model = "company/team/model-x"), context)
        assertThat(prompts.single().options!!.model).isEqualTo("team/model-x")
    }

    @Test
    fun `gives tools names that providers accept, and translates them back`() {
        client.respond(request(), context)
        val names = toolNames(prompts.single())
        assertThat(names).allMatch { it.matches(Regex("[A-Za-z0-9_-]{1,64}")) }.doesNotHaveDuplicates().hasSize(3)

        answer = AssistantMessage.builder().content("").toolCalls(listOf(
            AssistantMessage.ToolCall("c1", "function", names[0], """{"a":1}"""),
            AssistantMessage.ToolCall("c2", "function", "made_up", ""),
        )).build()
        assertThat(client.respond(request(), context)).isEqualTo(ModelReply.Calls("exact-model-1", 42, listOf(
            ToolCall("c1", script, jsonObject("a" to 1)), ToolCall("c2", "made_up", jsonObject()))))
    }

    @Test
    fun `never lets Spring AI run a tool`() {
        client.respond(request(), context)
        val callback = (prompts.single().options as ToolCallingChatOptions).toolCallbacks!!.first()
        assertThatThrownBy { callback.call("{}") }.hasMessageContaining("Only the engine runs tools")
    }

    @Test
    fun `keeps the order of earlier turns, with the results of one turn together`() {
        val call = { id: String -> ToolCall(id, script, jsonObject()) }
        client.respond(request(listOf(
            Turn.Calls(listOf(call("1"), call("2"))),
            Turn.Result("1", script, true, jsonOf("found")),
            Turn.Result("2", script, false, jsonOf("refused")),
            Turn.Output(jsonObject("wrong" to 1)),
            Turn.Correction("Not good"),
        )), context)
        val messages = prompts.single().instructions.drop(2)
        assertThat(messages.map { it.messageType })
            .containsExactly(MessageType.ASSISTANT, MessageType.TOOL, MessageType.ASSISTANT, MessageType.USER)
        val responses = (messages[1] as ToolResponseMessage).responses
        assertThat(responses.map { it.id() }).containsExactly("1", "2")
        assertThat(responses[1].responseData()).contains("refused").contains("false")
        assertThat((messages[0] as AssistantMessage).toolCalls[0].name()).isEqualTo(toolNames(prompts.single())[0])
    }

    @Test
    fun `reads JSON in a code block, and passes other text on as text`() {
        answer = AssistantMessage("```json\n{\"text\":\"ok\"}\n```")
        assertThat((client.respond(request(), context) as ModelReply.Output).output).isEqualTo(jsonObject("text" to "ok"))
        answer = AssistantMessage("I cannot do that")
        assertThat((client.respond(request(), context) as ModelReply.Output).output).isEqualTo(jsonOf("I cannot do that"))
    }

    @Test
    fun `does not accept an answer that was cut off`() {
        finishReason = "length"
        assertThatThrownBy { client.respond(request(), context) }.hasMessageContaining("before its answer was complete")
    }
}
