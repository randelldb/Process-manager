package processmanager.flow

import org.assertj.core.api.Assertions.assertThat
import org.assertj.core.api.Assertions.assertThatThrownBy
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertAll
import org.junit.jupiter.api.io.TempDir
import org.junit.jupiter.params.ParameterizedTest
import org.junit.jupiter.params.provider.Arguments
import org.junit.jupiter.params.provider.Arguments.arguments
import org.junit.jupiter.params.provider.MethodSource
import java.nio.file.Files
import java.nio.file.Path

private const val END = "  done: { type: end, outcome: done }\n"
private const val PERSON = "  person: { type: handoff, reason: Help. }\n"
private const val EMAIL = "trigger: { type: email, description: Anything. }"
private const val READING = "---\nname: reading\ndescription: Reads.\n---\nRead it."

private fun problems(steps: String, files: FlowFiles = emptyMap(), head: String = EMAIL): String {
    val result = validateFlow(mapOf(
        "flow.yaml" to "key: sample\nname: Sample\n$head\nstart: first\nsteps:\n$steps",
        "schemas/item.json" to """{"type":"object","properties":{"name":{"type":"string"}},"additionalProperties":false}""",
        "scripts/read.py" to "",
        "skills/reading/SKILL.md" to READING,
        "templates/hello.md" to "Hello",
    ) + files, Catalog())
    return if (result is Validation.Invalid) result.problems.joinToString("\n") else ""
}

private fun script(name: String, next: String, more: String = "") =
    "  $name: { type: script, run: scripts/read.py, next: $next$more }\n"

private fun agent(more: String) =
    "  first: { type: agent, input: {}, skills: [skills/reading], output_schema: schemas/item.json, next: done, $more }\n$END"

class ValidationTest {
    @Test
    fun `accepts a correct flow and fills in the limits`() {
        assertThat(problems(script("first", "done") + END)).isEmpty()
        assertThat(Limits()).isEqualTo(Limits(30, 100_000))
    }

    @ParameterizedTest(name = "refuses {0}")
    @MethodSource("wrongFlows")
    fun `refuses a wrong flow`(@Suppress("unused") name: String, steps: String, message: String) {
        assertThat(problems(steps)).contains(message)
    }

    companion object {
        @JvmStatic
        fun wrongFlows(): List<Arguments> = listOf(
            arguments("a step that cannot be reached", script("first", "done") + script("lost", "done") + END, "steps.lost: can never be reached"),
            arguments("an endless loop", script("first", "second") + script("second", "first"), "steps.first: is in an endless loop"),
            arguments("a next step that does not exist", script("first", "nowhere") + END, "names the step \"nowhere\""),
            arguments("a missing script", "  first: { type: script, run: scripts/gone.py, next: done }\n$END", "names the script \"scripts/gone.py\""),
            arguments("a script outside the package", "  first: { type: script, run: scripts/../../x.py, next: done }\n$END", "which does not exist"),
            arguments("a missing schema", script("first", "done", ", output_schema: schemas/gone.json") + END, "names the file \"schemas/gone.json\""),
            arguments("an unknown secret", script("first", "done", ", secrets: [TOKEN]") + END, "names the secret \"TOKEN\""),
            arguments("an unknown action", "  first: { type: action, action: shop.buy, next: done }\n$END", "names the action \"shop.buy\""),
            arguments("an unknown skill", agent("skill_choice: all").replace("skills/reading", "skills/gone"), "uses the skill \"skills/gone\""),
            arguments("an unknown tool", agent("skill_choice: all, tools: [{ use: \"mcp:a/b\", effect: read }]"), "uses the tool \"mcp:a/b\""),
            arguments("a write tool without a maximum", agent("skill_choice: all, tools: [{ use: \"mcp:a/b\", effect: write }]"), "max_calls"),
            arguments("a skill choice without a way out", agent("max_tool_calls: 1"), "on_no_skill: is required"),
            arguments("a way out that is not a person", agent("on_no_skill: done"), "must go to a person"),
            arguments("an unknown field", "  first: { type: end, outcome: done, extra: 1 }\n", "extra"),
            arguments("an unknown step type", "  first: { type: chat }\n", "steps.first.type"),
            arguments("a wait without a timeout", "  first: { type: wait, for: email_reply, from: \$.trigger.email.from, next: done, on_timeout: done }\n$END", "timeout"),
            arguments("a wait for somebody else", "  first: { type: wait, for: email_reply, from: a@b.c, timeout: P1D, next: done, on_timeout: done }\n$END", "steps.first.from"),
            arguments("an approval with half a timeout", "  first: { type: approval, assignees: ann, options: [yes], timeout: P1D, next: done }\n$END", "on_timeout"),
            arguments("a timeout in months", script("first", "done", ", timeout: P1M") + END, "steps.first.timeout"),
            arguments("a comparison without a value", "  first: { type: branch, when: [{ if: { path: \$.run.id, op: eq }, next: done }], else: done }\n$END", "value"),
            arguments("a reply to a chosen address", "  first: { type: action, action: email.reply, input: { template: templates/hello.md, to: a@b.c }, next: done }\n$END", "only to the original sender"),
            arguments("a reference to a later step", script("first", "second", ", input: { a: \$.steps.second.output }") + script("second", "done") + END, "may have no value here"),
            arguments("a reference to a field that is not in the schema",
                script("first", "second", ", output_schema: schemas/item.json") + script("second", "done", ", input: { a: \$.steps.first.output.price }") + END, "does not have"),
            arguments("a reference to a step that does not exist", script("first", "done", ", input: { a: \$.visits.gone }") + END, "names a step that does not exist"),
            arguments("a reference with an unknown root", script("first", "done", ", input: { a: \$.secrets.x }") + END, "must start with"),
            arguments("the output of an approval on the path where nobody decided",
                "  first: { type: approval, assignees: ann, options: [yes], timeout: P1D, next: done, on_timeout: after }\n" +
                    script("after", "done", ", input: { a: \$.steps.first.output }") + END, "may have no value here"),
            arguments("a value that only one of two paths has",
                "  first: { type: branch, when: [{ if: { path: \$.trigger.email.text, op: is_empty }, next: extra }], else: last }\n" +
                    script("extra", "last") + script("last", "done", ", input: { a: \$.steps.extra.output }") + END, "may have no value here"),
        )
    }

    @Test
    fun `refuses a template field that the step does not provide`() {
        val steps = "  first: { type: action, action: email.reply, input: { template: templates/hello.md }, next: done }\n$END"
        assertThat(problems(steps, mapOf("templates/hello.md" to "Hello {{ name }}"))).contains("uses \"name\"")
        assertThat(problems(steps, mapOf("templates/hello.md" to "Hello {{ name"))).contains("placeholder")
    }

    @Test
    fun `refuses wrong files`() {
        val steps = agent("skill_choice: all")
        assertThat(problems(steps)).isEmpty()
        assertThat(problems(steps, mapOf("skills/reading/SKILL.md" to READING.replace("name: reading", "name: other"))))
            .contains("must be the same as its folder")
        assertThat(problems(steps, mapOf("schemas/item.json" to """{"type":"wrong"}"""))).contains("is not a valid JSON Schema")
        assertThat(problems(steps, mapOf("schemas/item.json" to "{"))).contains("is not a valid JSON Schema")
        assertThat(problems(steps, mapOf("../outside.md" to ""))).contains("is not a valid path")
        assertThat(problems(steps, mapOf("tests/a.yaml" to "name: a"))).contains("tests/a.yaml")
        assertThat(problems(steps + "  done: { type: end, outcome: twice }\n")).contains("is not valid YAML")
    }

    @Test
    fun `refuses an email step in a flow that is started by hand`() {
        val steps = "  first: { type: action, action: email.reply, input: { template: templates/hello.md }, next: person }\n$PERSON"
        assertThat(problems(steps, head = "trigger: { type: manual, description: By hand. }")).contains("email trigger")
    }
}

class ValuesTest {
    @Test
    fun durations() {
        assertThat(parseDuration("P5D")!!.toDays()).isEqualTo(5)
        assertThat(parseDuration("P1DT1H1M1S")!!.toSeconds()).isEqualTo(90_061)
        assertAll(listOf("P1M", "P", "PT", "P1DT", "5 days", "PT0S", "P999D", "P99999999999999W").map { wrong ->
            { assertThat(parseDuration(wrong)).describedAs(wrong).isNull() }
        })
    }

    @Test
    fun `references read only what exists, at any depth`() {
        val scope = Scope(
            roots = mapOf("trigger" to json.readTree("""{"email":{"from":"a@b.c"}}"""), "replies" to json.readTree("""[{"text":"one"}]""")),
            outputs = mapOf("read" to json.readTree("""{"items":[1,2]}""")), visits = mapOf("read" to 2))
        val value = json.readTree("""{"a":["$.steps.read.output.items.1","$.replies.0.text"],"b":"$.visits.read","c":"$.trigger.gone","d":"plain"}""")
        assertThat(resolveValue(value, scope)).isEqualTo(json.readTree("""{"a":[2,"one"],"b":2,"c":null,"d":"plain"}"""))
        assertThatThrownBy { resolveReference("$.steps.other.output", scope) }.hasMessageContaining("no output yet")
    }

    @Test
    fun `templates fill in text and refuse empty values`() {
        val values = json.readTree("""{"a":{"b":"$1 {{ x }}"},"list":["x",2],"none":null}""") as tools.jackson.databind.node.ObjectNode
        assertThat(renderTemplate("{{ a.b }} and {{list}}", values)).isEqualTo("$1 {{ x }} and x, 2")
        assertThatThrownBy { renderTemplate("{{ none }}", values) }.hasMessageContaining("no text value")
    }

    @Test
    fun `text that PostgreSQL cannot store is cleaned`() {
        val dirty = jsonObject("a" to "x\u0000y", "b" to listOf("\ud800", "\ud83d\ude00"))
        assertThat(dirty.cleaned()).isEqualTo(jsonObject("a" to "xy", "b" to listOf("\ufffd", "\ud83d\ude00")))
    }

    @Test
    fun `numbers are compared by value`() {
        assertThat(json.readTree("[1, 2.50]").sameAs(json.readTree("[1.0, 2.5]"))).isTrue()
        assertThat(jsonOf(1).sameAs(jsonOf("1"))).isFalse()
    }

    @Test
    fun `schema problems name the field`() {
        assertThat(schemaProblem("""{"required":["amount"]}""", jsonObject())).contains("amount")
        assertThat(schemaProblem("""{"required":["amount"]}""", jsonObject("amount" to 1))).isNull()
    }

    @Test
    fun `a flow folder may not contain links`(@TempDir folder: Path) {
        Files.writeString(folder.resolve("flow.yaml"), "key: a")
        assertThat(readFlowFolder(folder)).isEqualTo(mapOf("flow.yaml" to "key: a"))
        Files.createSymbolicLink(folder.resolve("link.md"), Path.of("/etc/hostname"))
        assertThatThrownBy { readFlowFolder(folder) }.hasMessageContaining("link.md is a link")
    }
}
