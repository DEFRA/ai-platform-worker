---
description: 'Use when writing or updating Vitest test files (*.test.js) or test fakes in this repo: handlers, ports, adapters, the consumer and the plugin. Covers where tests live, the in-memory fakes, the Octokit fake HTTP and the contract suites.'
applyTo: 'tests/**'
---

# Testing Conventions

- All tests live under `tests/`, never beside the source. A test that imports a module and calls it goes in `tests/unit/`, mirroring `src/` exactly (`src/commands/handlers/submit.js` is tested by `tests/unit/commands/handlers/submit.test.js`). A test that drives an entry point (the commands consumer through the SQS fake, the Hapi plugin through the server) goes in `tests/integration/`, mirroring the `src/` directory. Fakes, fixtures and contract suites live in `tests/fixtures/` (`fakes/`, `contracts/`).
- Use Vitest globals directly (`describe`, `test`, `expect`, `vi`) with no import. Coverage thresholds are 95 on every metric: a new branch needs a test.
- **No database, no network.** GitHub is the in-memory `GitHubClient` fake (`tests/fixtures/fakes/in-memory-github-client.js`) for handler and reconciler tests, and a route table over a fake `fetch` (`tests/fixtures/fakes/fake-github-http.js`) under a real Octokit for the adapter and the App client. SQS is a fake `send` (`tests/fixtures/fakes/fake-sqs-queue.js` is an in-memory FIFO queue with a dead-letter queue, driven by the real `sqs-consumer`). Floci runs locally for a manual end-to-end check (README) and for the `*.floci.test.js` suite, which `npm test` skips unless `FLOCI_ENDPOINT` is set and the `floci` job of `check-pull-request.yml` runs against a Floci service container.
- **Contract suites.** The `GitHubClient` contract (`tests/fixtures/contracts/github-client-contract.js`) runs against the fake and the Octokit adapter; an adapter and its fake must both pass it. Contract suites live under `tests/`, so they are outside coverage and run through the adapters' tests.
- **Pure modules** (`status-mapper.js`, `resources-mapper.js`) are tested without I/O; assert every event the mapper builds against `validateEvent`.
- **Name tests by behaviour**: the outer `describe` is a plain-English subject (`the submit handler`, never `#submit`), nested `describe` blocks read `when ...`, and a test title is a present-tense statement of the observable outcome, never starting with `Should`. Put the acceptance criterion in the `describe` name where one applies (for example `AC3: a duplicate command creates no second dispatch`).
- **Restore what a test mutates.** Set environment variables with `vi.stubEnv()` and undo them in `afterEach(() => { vi.unstubAllEnvs() })`; never assign `process.env` directly. Restore spies with `vi.restoreAllMocks()` and fake timers with `vi.useRealTimers()` in `afterEach`, not at the end of a test body, so a failed assertion cannot leak state into the next test.
- **Never weaken a test** to make it pass, and never assert on a secret, a document or a requester appearing in a log.
- On Windows `npm test` fails on the Unix env prefix: run `$env:TZ='UTC'; npx vitest run --coverage`. Run `npm run lint:fix` after creating files, because neostandard checks line endings and style.
