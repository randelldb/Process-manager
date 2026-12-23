# How to write a flow

A flow is a folder. Nothing outside the folder is visible to it. All files are UTF-8 text.

```text
flow.yaml        trigger, steps, order and limits
skills/          one folder per skill, with SKILL.md and optional scripts/
scripts/         programs for script steps
templates/       email texts
schemas/         JSON Schemas (draft 2020-12) for step output
tests/           samples with the expected path
```

[`examples/software-approval-box`](../examples/software-approval-box) is the smallest useful flow.
[`examples/software-approval`](../examples/software-approval) has every step type.

## Trigger and limits

A trigger is `email` or `manual`. An `email` trigger has a `description`, and optionally `not_for` and `rules`. A `manual`
trigger has a `description`, and optionally an `input_schema`.

`limits` is optional. A run may visit 30 steps and use 100,000 model tokens unless the flow says otherwise.

## Steps

| Type | Required | Optional |
| --- | --- | --- |
| `agent` | `input`, `skills`, `output_schema`, `next`, and `on_no_skill` for `by_request` | `skill_choice` (`by_request` or `all`), `tools`, `max_tool_calls` (10), `model` |
| `script` | `run`, `next` | `input`, `secrets`, `network`, `timeout` (`PT1M`), `retry_safe` (`false`), `output_schema` |
| `action` | `action`, `next` | `input`, `timeout` (`PT1M`), `retry_safe` (`false`), `output_schema` |
| `approval` | `assignees`, `options`, `next` | `show`, `timeout` together with `on_timeout` |
| `branch` | `when`, `else` | |
| `wait` for `email_reply` | `from: $.trigger.email.from`, `timeout`, `next`, `on_timeout` | |
| `wait` for `connection_event` | `connection`, `correlation`, `output_schema`, `timeout`, `next`, `on_timeout` | |
| `handoff` | `reason` | |
| `end` | `outcome` | |

- `on_no_skill` must lead to a `handoff` or an `approval`, so that a person sees the request.
- `email.reply` takes a `template` and the values for it. It always goes to the sender of the original email.
- `retry_safe: true` promises that repeating the step does no harm.
- The output of an approval has `choice`, `decided_by`, `comment` and `decided_at`.
- Durations are ISO 8601, such as `P5D` or `PT30S`. Years and months are not allowed, because their length varies.

## References and templates

A value that starts with `$.` is a reference: `$.trigger.email`, `$.trigger.input`, `$.steps.<name>.output`, `$.replies`,
`$.visits.<name>` or `$.run`. An email has `from`, `to`, `subject`, `text`, `message_id` and `received_at`.

A template fills in `{{ name }}` or `{{ name.field }}`, and has no logic. A list becomes text with commas. If a value is
empty, the email is not sent and the run goes to a person.

## Tests

Publishing runs every file in `tests/`. A test carries out no action. It says what the outside world answers:

```yaml
name: A missing detail is asked for
email: { from: sam@example.com, subject: Drawboard, text: May I use it? }
model:                      # per agent step, one answer for each visit
  extract_request:
    - output: { missing: [purpose] }
    - output: { missing: [] }
scripts:                    # per script step, one output for each visit
  check_catalogue:
    - { status: unknown }
events:                     # one for each time the run waits
  - reply: For drawing.
  - decide: approved        # or "event: <payload>" or "timeout: true"
expect:
  path: [extract_request, ask_requester, wait_for_requester, extract_request, check_catalogue, ask_decision, closed]
  outcome: decided          # or "needs_attention: true"
```

A model answer can also be `{ open_skills: [name], output: ... }` or `{ no_skill: reason }`. `actions` works like `scripts`.
