# Process manager

An open source app in which people set up their own processes. A trigger, such as a certain type of email, starts a
flow. Each run of a flow has its own session, with only the context, skills and scripts of that flow. The flow decides
the order of the steps, not the language model.

**Status: phase 1 of 7.** The engine works, with fake connections. There are no screens, mailboxes or AI providers yet.

## Try it

You need Node.js 22.18 or later and Docker.

```sh
npm ci
docker compose up -d --wait
npm run demo
```

The demo publishes the two flows in [`examples/`](examples) and runs them. The mailbox, the model and the scripts give
fixed answers. The database, the worker and the engine are real.

## Develop

```sh
npm run check   # types
npm test        # needs the database from compose.yaml, or TEST_DATABASE_URL
```

`npm run worker` starts a worker with nothing connected, and needs `DATABASE_URL`. A step that needs a mailbox, model or
script then goes to a person.

| Folder | Contents |
| --- | --- |
| `packages/flow` | Flow format, validation, references and templates |
| `packages/engine` | What a step does and what comes next. It has no network or database code |
| `packages/store` | PostgreSQL: published flows, runs, waits, approvals and the audit log |
| `apps/worker` | The process that runs the engine and its timers |
| `examples` | Example flows with made-up data. The core does not use them |
| `tests` | The checks of the phase, and tests of the rules that the app must never break |

- [How to write a flow](docs/flow-format.md)
- [What phase 1 contains, and the choices made in it](docs/phase-1.md)

## Licence

[Apache 2.0](LICENSE)
