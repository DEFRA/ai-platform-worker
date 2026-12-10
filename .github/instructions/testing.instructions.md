---
description: 'Use when writing or updating Vitest test files (*.test.js) or test fakes in this repo: handlers, ports, adapters, the consumer and the plugin. Covers where tests live, the in-memory fakes, the Octokit fake HTTP and the contract suites.'
applyTo: 'tests/**'
---

# Testing Conventions

- Placement, naming, restoring state and Vitest globals follow the AICE `javascript-testing-standards` skill in ai-platform-agents; this file adds only this repo's setup below. Fakes, fixtures and contract suites live in `tests/fixtures/` (`fakes/`, `contracts/`). Coverage thresholds are 95 on every metric: a new branch needs a test.
- **No database, no network.** GitHub is the in-memory `GitHubClient` fake (`tests/fixtures/fakes/in-memory-github-client.js`) for handler and reconciler tests. Divergence from AICE testing standard 2.4.1 (intercept HTTP with `nock`): the adapter and the App client use a route table over a fake `fetch` (`tests/fixtures/fakes/fake-github-http.js`) under a real Octokit, to be migrated to `nock` (DEFRA/ai-platform-discovery-docs#117 item 8). SQS is a fake `send` (`tests/fixtures/fakes/fake-sqs-queue.js` is an in-memory FIFO queue with a dead-letter queue, driven by the real `sqs-consumer`). Floci runs locally for a manual end-to-end check (README) and for the `*.floci.test.js` suite, which `npm test` skips unless `FLOCI_ENDPOINT` is set and the `floci` job of `check-pull-request.yml` runs against a Floci service container.
- **Contract suites.** The `GitHubClient` contract (`tests/fixtures/contracts/github-client-contract.js`) runs against the fake and the Octokit adapter; an adapter and its fake must both pass it. Contract suites live under `tests/`, so they are outside coverage and run through the adapters' tests.
- **Pure modules** (`status-mapper.js`, `resources-mapper.js`) are tested without I/O; assert every event the mapper builds against `validateEvent`.
- **Name tests by behaviour**: put the acceptance criterion in the `describe` name where one applies (for example `AC3: a duplicate command creates no second dispatch`) and nest `when ...` blocks.
- **Restore what a test mutates** in `afterEach`, not at the end of a test body, so a failed assertion cannot leak state into the next test.
- **Never weaken a test** to make it pass, and never assert on a secret, a document or a requester appearing in a log.
- On Windows `npm test` fails on the Unix env prefix: run `$env:TZ='UTC'; npx vitest run --coverage`. Run `npm run lint:fix` after creating files, because neostandard checks line endings and style.
