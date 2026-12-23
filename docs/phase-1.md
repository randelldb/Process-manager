# Phase 1: the engine

This phase has the flow format, validation, database and engine, including approvals. Mail, model, scripts and other
connections are fakes in the tests and the demo.

## The checks

Each check of the handover plan is a group of tests in [`tests/phase-1.test.ts`](../tests/phase-1.test.ts).
[`tests/rules.test.ts`](../tests/rules.test.ts) covers the rules that the app must never break, as far as this phase
builds them.

The restart check stops the worker just before and just after every call to the database or the outside world, one
moment at a time. It then lets a new worker finish the run, and counts the emails. `tests/worker.test.ts` does the same
to a real process with `kill -9`, in the middle of sending an email.

## How a restart repeats nothing

1. The engine saves that a step begins before it does anything outside the database.
2. Every action has a fixed key, made of run, step and visit.
3. After a restart, the engine asks the connection whether the action with that key took place.
   - It did: the run continues with that result.
   - It did not: the engine does it now.
   - The connection cannot tell: the run goes to a person, unless the step is `retry_safe`.

A mail connector must therefore be able to find a sent email by its key. Without that, a badly timed restart hands the
run to a person.

## Where the plan was unclear

| In the plan | Choice |
| --- | --- |
| Both example flows have the key `software-approval`, so the second would become version 2 of the first. | The box of skills is `software-approval-box`. |
| Publishing requires a limit on step visits, but the simplest flow has none. | A flow without limits gets 30 step visits and 100,000 tokens. |
| Both examples use scripts, but the script runner belongs to phase 3. | Scripts are fakes. No script from a flow is executed. |
| A restart must finish the run, but an action with an unknown result must not be repeated. | The engine asks the connection first, as described above. |
| Publishing runs the tests of a flow, but the format of a test is not given. | See [the flow format](flow-format.md#tests). The expected route of an email follows with routing in phase 2. |
| Templates are not described. | Placeholders only, without logic. |
| `$.steps.<name>.output` is the output of the last visit, but that visit can end without one. | The output is then gone, and publishing refuses a reference that could meet this. |
| Rule 5 sends a request without a fitting skill to a person, but `on_no_skill` could name any step. | It must name a `handoff` or an `approval`. |

## Left for later phases

- Routing, including the choice of the run that a reply belongs to. The engine only checks that the run waits for that sender.
- Accounts and roles. The functions that decide, publish and cancel trust the name that the caller gives.
- The tables for connections, attachments, drafts and conversations.
- Deleting old runs.
