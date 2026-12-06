---
type: doc
name: testing-strategy
description: Test layers, the integration database, race tests and coverage
category: testing
generated: 2026-11-01
status: filled
scaffoldVersion: "2.0.0"
---

# Testing strategy

Vitest 4, three projects in `vitest.config.ts`:

| Project | Files | Needs | What it proves |
| --- | --- | --- | --- |
| `unit` | `test/unit/**/*.test.ts` | nothing | Money arithmetic, account holds, the reservation state machine, the request fingerprint, config parsing, problem mapping |
| `tooling` | `eslint-rules/*.test.mjs`, `scripts/*.test.mjs` | nothing | the local ESLint rules (RuleTester) and the context-surface scripts |
| `integration` | `test/integration/**/*.test.ts` | PostgreSQL | the whole stack through `app.inject`, against a real database, and every response against the OpenAPI document |

`npm test` runs all three; `npm run test:coverage` adds the V8 coverage gate: **80% on lines,
branches, functions and statements** over `src/` (the composition root `src/server.ts` is
excluded: it only wires tested parts together).

## Integration tests

- `test/integration/global-setup.ts` **drops and recreates** `<database>_test` next to the database
  in `DATABASE_URL`, and migrates it. Every run starts from an empty schema; development data is
  never touched. CI uses a `services: postgres` container.
- Files run **one after another** (`fileParallelism: false`): the expiry sweep is global, and a
  sweep in one file must not expire another file's reservations. Inside a file, requests run
  concurrently wherever that is the point.
- Each test uses **fresh accounts** (`fundedAccount`, `newAccountId`) and fresh keys (`newKey`), so
  tests never share state.
- **Every file ends each test with `expectLedgerConsistent(pool)`**: the `account_discrepancies`
  view is empty and each account's last `balance_after` equals its balance, across the whole
  database.
- **Every response is checked against the contract.** `createTestContext` hooks `watchContract`
  (`test/integration/contract.ts`) into its app: each response is matched to its operation in the
  OpenAPI document, and an undocumented status, header, media type or property, or a missing
  required header, is recorded. Each file calls `expectContractKept()` in its `afterEach`.
- Requests go through `post`, `patch` and `get`, and the transitions through `capture` and
  `release`, all in `helpers.ts`; `reservationOn` places a reservation and returns its id.
- Time is a `FakeClock` the test advances; nothing sleeps waiting for an expiry.

## Race tests do not rely on luck

- The parallel replay tests use `slowAccountLocks(50)`: every transaction stays open 50 ms after
  locking the account, so duplicates are certain to arrive while the original is in flight.
- `interceptTransactions` decorates the transaction runner to inject a failure (the "crash
  mid-operation" test) or a delay, without mocks of `pg`.
- Verified by mutation: removing `FOR UPDATE` from the account lock fails the concurrency tests;
  replacing the `ON CONFLICT` claim with a check-then-insert fails the parallel replay tests.

## What each integration file covers

| File | Scenarios |
| --- | --- |
| `lifecycle.test.ts` | every route of `/v1`: credit, read, reserve, capture and release through `PATCH`, second capture, release after capture, 402, 404; the old routes answering 404 |
| `http-conventions.test.ts` | 422 with JSON Pointers, the `PATCH` body rules, 400 (JSON, missing or malformed key), 413, 415, 406, `ETag` and `304`, `X-Request-Id`, the probes, the served OpenAPI document |
| `idempotency.test.ts` | sequential and parallel replays (`POST` and `PATCH`), 422 on another payload or endpoint, stored rejections, `409` with `Retry-After` for a request in flight, a crash that leaves the key retryable |
| `concurrency.test.ts` | 50 parallel reserves on an account that affords 23; uneven amounts; capture racing release; a mixed workload |
| `expiry.test.ts` | sweep timing, late capture, final states untouched, four sweeps in parallel |
| `invariants.test.ts` | a seeded random workload of every operation; SQL that tries to break each database guard |
| `migrate.test.ts` | the schema built on an empty database; idempotent and concurrent migration runs |

## Conventions

- **Files mirror the code.** A unit test sits in `test/unit/` named after the module it covers:
  `src/domain/money.ts` → `test/unit/money.test.ts`, `src/application/idempotency.ts` →
  `test/unit/idempotency.test.ts`, `src/infrastructure/config.ts` → `test/unit/config.test.ts`,
  `src/http/problems.ts` → `test/unit/problems.test.ts`.
  Integration tests are named after the behaviour they prove (`lifecycle`, `idempotency`,
  `concurrency`, `expiry`, `invariants`, `migrate`), because they cross every layer. Tests of the
  tooling sit next to it: `eslint-rules/*.test.mjs`, `scripts/*.test.mjs`.
- **Arrange, act, assert**, separated by blank lines, one behaviour per `it`. The test name states
  the behaviour (`'a capture after expiry is refused even if the sweep has not run yet'`), not the
  method called.
- **Assert on what a client sees**: the response through `post()` / `patch()` / `get()` /
  `app.inject`, the account through `GET /v1/accounts/{id}`, and database state through
  `countRows` or SQL. Never on private fields or on the order of internal calls.
- **Fakes over mocks.** No `vi.mock` and no mocks of `pg`. Time is the `FakeClock` of
  `test/integration/helpers.ts`, behind the `Clock` port (`src/application/clock.ts`); a fault or a
  delay is a decorator on the transaction runner (`interceptTransactions`, `slowAccountLocks`),
  passed to `createTestContext`. A new kind of fault is a new decorator, not a mock.
- **Builders for test data.** Integration tests create their data with `fundedAccount`,
  `newAccountId` and `newKey`, so every test owns fresh rows and keys. Unit tests build domain
  objects with a small local builder that takes only the fields the test varies
  (`newReservation(amount, ttlSeconds)` in `reservation.test.ts`), and fixed instants
  (`t0`, `at(seconds)`) instead of `new Date()`.
- **An injected clock, never the real one.** Code under test reads time from `Clock`; the test moves
  it with `clock.advanceSeconds`. Nothing sleeps waiting for an expiry or a TTL.
- **Limits that keep the suite deterministic**:
  - integration files run one after another (`fileParallelism: false`), because the sweep is global;
  - races are forced with `slowAccountLocks(50)`, not left to timing;
  - randomized workloads use the seeded PRNG of `invariants.test.ts` (mulberry32, fixed seed), so a
    failure replays exactly; never `Math.random()` in a test;
  - `testTimeout` is 20 s for integration: a test that needs more is waiting on something it should
    have forced;
  - every test ends with `expectLedgerConsistent(pool)`.
- Literal amounts are fine in tests (`no-magic-numbers` is off there); they are the readable form
  of a test case.
