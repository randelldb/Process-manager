# Process manager

An open source app in which people set up their own processes. A trigger, such as a certain type of email, starts a
flow. Each run of a flow has its own session, with only the context, skills and scripts of that flow. The flow decides
the order of the steps, not the language model.

**Status: phase 1 of 7.** The engine works, with fake connections. There are no screens, mailboxes or AI providers yet.

## Try it

You need Java 21 and Docker.

```sh
docker compose up -d --wait
./gradlew -q :demo:run
```

The demo publishes the two flows in [`examples/`](examples) and runs them. The mailbox, the model and the scripts give
fixed answers. The database, the worker and the engine are real.

## Develop

```sh
./gradlew build   # compiles, and runs all tests. The tests start their own database with Docker
```

`./gradlew :apps:worker:bootRun` starts a worker with nothing connected. It needs `SPRING_DATASOURCE_URL`,
`SPRING_DATASOURCE_USERNAME` and `SPRING_DATASOURCE_PASSWORD`. A step that needs a mailbox, model or script then goes to
a person.

The app is written in Kotlin with Spring Boot and PostgreSQL. The screens will be written in TypeScript with React.

| Folder | Contents |
| --- | --- |
| `modules/flow` | Flow format, validation, references and templates |
| `modules/engine` | What a step does and what comes next. It has no network, database or Spring code |
| `modules/store` | PostgreSQL: published flows, runs, waits, approvals and the audit log |
| `modules/model` | Model calls through Spring AI. No provider is configured yet |
| `apps/worker` | The process that runs the engine and its timers, and the checks of the phase |
| `demo` | The demo with fake connections |
| `examples` | Example flows with made-up data. The core does not use them |

- [How to write a flow](docs/flow-format.md)
- [What phase 1 contains, and the choices made in it](docs/phase-1.md)

## Licence

[Apache 2.0](LICENSE)
