# reserve-capture-ledger

[![CI](https://github.com/NicollasFrazao/reserve-capture-ledger/actions/workflows/ci.yml/badge.svg)](https://github.com/NicollasFrazao/reserve-capture-ledger/actions/workflows/ci.yml)

Idempotent per-request billing on **PostgreSQL**, in TypeScript.

A client that pays per request first **reserves** the most a request can cost, does the work, then **captures** what it actually cost; the rest of the hold goes back to the account. If the work is abandoned, the client **releases** the hold, and a hold nobody resolves **expires**. Every change to a balance is a row in an append-only ledger.

The interesting part is not the arithmetic. It is keeping that arithmetic right when clients retry, when requests race each other, and when a process dies halfway.

## What it prevents

| Failure mode | How it happens | What stops it here |
|---|---|---|
| Double charge on retries | A timeout makes the client resend a capture that had already succeeded | `Idempotency-Key`: the second request gets the stored response and changes nothing |
| Double charge on simultaneous retries | Two copies of the same request arrive at the same moment, both see "key not used yet" | The key is claimed with an `INSERT` under a unique constraint, inside the operation's transaction; the second copy waits for the first, then replays its response (or, past a bounded wait, gets a `409` with `Retry-After`) |
| Overdraft under concurrency | Fifty reserves read the same available balance before any of them writes | The account row is locked (`SELECT … FOR UPDATE`) for the read-check-write; a `CHECK (held <= balance)` makes an overdraft impossible to commit anyway |
| Lost holds | A client reserves and crashes; the credits stay locked forever | Every reservation has an expiry; a sweep releases expired holds, and a late capture is refused |
| Double settlement | A capture and a release race on the same reservation | Reservations move `reserved → captured \| released \| expired` exactly once, enforced by the domain and by a database trigger |
| Books that drift | A bug updates a balance without recording why | The balance is checked against the sum of ledger entries after every test scenario; ledger rows cannot be updated or deleted |

## How it works

```mermaid
flowchart LR
    C[Client] -- "POST / PATCH + Idempotency-Key" --> H[HTTP adapter /v1<br/>Fastify + zod]
    H --> S[LedgerService<br/>application]
    S --> D[Domain<br/>Account, Reservation, Money]
    S -- "one transaction per request" --> R[Repositories<br/>pg]
    R --> P[(PostgreSQL 16)]
    W[Expiry sweep<br/>setInterval] --> S
```

Every write follows the same path, in one database transaction:

```mermaid
sequenceDiagram
    participant S as LedgerService
    participant DB as PostgreSQL
    S->>DB: BEGIN
    S->>DB: INSERT idempotency_keys ON CONFLICT DO NOTHING
    alt key already existed
        S->>DB: SELECT fingerprint, outcome
        Note over S: same fingerprint: replay the stored outcome<br/>different fingerprint: 422
    else key claimed
        S->>DB: SAVEPOINT
        S->>DB: SELECT … FROM accounts FOR UPDATE
        Note over S: domain decides (hold, capture, release)
        S->>DB: UPDATE accounts / reservations, INSERT ledger_entries
        S->>DB: UPDATE idempotency_keys SET outcome
    end
    S->>DB: COMMIT
```

The key, the effect and the stored response commit together or not at all. There is no state in which the effect happened and the key does not know about it, or the reverse.

## Data model

```mermaid
erDiagram
    accounts ||--o{ reservations : holds
    accounts ||--o{ ledger_entries : records
    reservations ||--o| ledger_entries : "captured as"
    accounts {
        text id PK
        bigint balance "CHECK >= 0"
        bigint held "CHECK held <= balance"
    }
    reservations {
        uuid id PK
        text account_id FK
        bigint amount "CHECK > 0"
        text status "reserved | captured | released | expired"
        bigint captured_amount "set iff captured, <= amount"
        timestamptz expires_at
        timestamptz finalized_at
    }
    ledger_entries {
        bigint id PK
        text account_id FK
        text kind "credit | capture"
        bigint amount "signed: + credit, - capture"
        bigint balance_after
        uuid reservation_id "UNIQUE, set iff capture"
    }
    idempotency_keys {
        text key PK
        text operation
        text fingerprint "sha256 of operation + parameters"
        json outcome
    }
```

- Amounts are integers of minor units everywhere: `bigint` in the database, safe integers in TypeScript. A fraction is rejected, never rounded.
- `available = balance - held`. `held` is a running total of active reservations, kept on the account row so a reserve needs one locked row, not an aggregate.
- Two facts are stored twice on purpose and checked against each other: `balance` against `sum(ledger_entries.amount)`, and `held` against the active reservations. The `account_discrepancies` view lists any account where they disagree; the tests require it to be empty.
- The database enforces the rules a bug in the application could break: non-negative balances, `held <= balance`, one capture per reservation, signs that match the entry kind, terminal reservation states, and an append-only ledger (triggers reject `UPDATE`, `DELETE` and `TRUNCATE`).

The schema is a single file: [`migrations/001_schema.sql`](migrations/001_schema.sql).

## API

Every public route is under `/v1` and follows the [API conventions](.context/docs/api-conventions.md). The contract is the OpenAPI 3.1 document served at `GET /v1/openapi.json`, generated from the same zod schemas that validate the requests.

- JSON properties and parameters are in `snake_case`. Amounts are integers of minor units of one unit of credit.
- Every write (`POST` and `PATCH`) requires an `Idempotency-Key` header (1 to 255 visible ASCII characters). The same key and body replay the first response, with `Idempotent-Replayed: true`.
- Requests with a body send `Content-Type: application/json`, or `application/merge-patch+json` for a `PATCH`. Unknown properties are refused.
- Every response carries `X-Request-Id`: the caller's when it is 1 to 128 of `A-Z a-z 0-9 _ . : -`, a new UUID otherwise.
- Reads carry an `ETag`; an `If-None-Match` that names it is answered `304 Not Modified`.

### `POST /v1/accounts/{id}/credits`

Top-up. Opens the account on its first credit. `id`: letters, digits, `_` or `-`, up to 64.

```http
POST /v1/accounts/acct-42/credits
Idempotency-Key: 7d1f0c2e-topup-0001
Content-Type: application/json

{"amount": 10000}
```

`201 Created`, with the account after the credit:

```json
{"id": "acct-42", "balance": 10000, "held": 0, "available": 10000}
```

### `GET /v1/accounts/{id}`

```http
GET /v1/accounts/acct-42
```

`200 OK`, with `ETag: "<hash>"` and `Cache-Control: private, no-cache`:

```json
{"id": "acct-42", "balance": 10000, "held": 0, "available": 10000}
```

The same request with `If-None-Match: "<hash>"` is a `304 Not Modified` with no body while the account is unchanged.

### `POST /v1/reservations`

Holds `amount` of the available balance. `ttl_seconds` is optional (default 900, maximum 86400).

```http
POST /v1/reservations
Idempotency-Key: 7d1f0c2e-reserve-0001
Content-Type: application/json

{"account_id": "acct-42", "amount": 2500, "ttl_seconds": 300}
```

`201 Created`, with `Location: /v1/reservations/ccaeadfb-8339-4644-ad09-5269cc2ff6a0`:

```json
{"id": "ccaeadfb-8339-4644-ad09-5269cc2ff6a0", "account_id": "acct-42", "amount": 2500,
 "status": "reserved", "captured_amount": null, "released_amount": null,
 "expires_at": "2026-12-06T10:15:00.000Z", "created_at": "2026-12-06T10:10:00.000Z",
 "finalized_at": null}
```

### `GET /v1/reservations/{id}`

`200 OK` with the reservation, as above, and an `ETag`; `304` on a matching `If-None-Match`.

### `PATCH /v1/reservations/{id}`: capture

Capturing and releasing change the reservation's `status` and amounts, so they are a JSON Merge Patch of the reservation, not verbs in the path ([ADR 0004](.context/docs/adr/0004-rest-resources-capture-and-release-as-a-patch.md)). A capture debits `captured_amount` (at most the reserved amount) and releases the rest.

```http
PATCH /v1/reservations/ccaeadfb-8339-4644-ad09-5269cc2ff6a0
Idempotency-Key: 7d1f0c2e-capture-0001
Content-Type: application/merge-patch+json

{"status": "captured", "captured_amount": 1800}
```

`200 OK`, with the reservation:

```json
{"id": "ccaeadfb-8339-4644-ad09-5269cc2ff6a0", "account_id": "acct-42", "amount": 2500,
 "status": "captured", "captured_amount": 1800, "released_amount": 700,
 "expires_at": "2026-12-06T10:15:00.000Z", "created_at": "2026-12-06T10:10:00.000Z",
 "finalized_at": "2026-12-06T10:12:00.000Z"}
```

### `PATCH /v1/reservations/{id}`: release

Cancels the hold; nothing is debited. Allowed until the reservation is final, including after its expiry time if the sweep has not reached it yet.

```http
PATCH /v1/reservations/ccaeadfb-8339-4644-ad09-5269cc2ff6a0
Idempotency-Key: 7d1f0c2e-release-0001
Content-Type: application/merge-patch+json

{"status": "released"}
```

`200 OK`, with the reservation (`"status": "released"`, `"captured_amount": null`, `"released_amount": 2500`).

`captured_amount` is required with `captured` and refused with `released`; any other `status` or property is a `422`. A reservation leaves `reserved` once: a second capture, or a release after a capture, is a `409 invalid_transition`.

### Operational routes

Outside `/v1` and its compatibility promise: `GET /health/live` answers `200 {"status": "ok"}` while the process runs; `GET /health/ready` answers the same when PostgreSQL answers too, and `503 service_unavailable` with `Retry-After` otherwise.

### Errors

Every error is a problem details document (RFC 9457), `Content-Type: application/problem+json`:

```json
{"type": "/problems/insufficient-funds", "title": "Insufficient funds", "status": 402,
 "detail": "account acct-42 has 30 available, 31 requested", "code": "insufficient_funds",
 "request_id": "0b5e2c8e-5d0a-4a6f-9d43-6f1f2b2f7c11",
 "account_id": "acct-42", "requested": 31, "available": 30}
```

`type` is `/problems/` and the `code` in kebab-case; `code` is the same identifier for clients that switch on it; `request_id` is the response's `X-Request-Id`. The structured details of a code (`available`, `from`, `to`, …) are extension members. A validation failure lists every invalid field in `errors`, with a JSON Pointer into the body or the name of a parameter:

```json
{"type": "/problems/validation-failed", "title": "Validation failed", "status": 422,
 "detail": "the request has 1 invalid field", "code": "validation_failed",
 "request_id": "0b5e2c8e-5d0a-4a6f-9d43-6f1f2b2f7c11",
 "errors": [{"pointer": "/captured_amount", "detail": "Invalid input: expected number, received undefined"}]}
```

| Status | `code` | When |
|---|---|---|
| 400 | `malformed_request` | Unreadable JSON, a malformed `Idempotency-Key` |
| 400 | `idempotency_key_required` | A write without `Idempotency-Key` |
| 402 | `insufficient_funds` | The available balance does not cover the reservation |
| 404 | `account_not_found`, `reservation_not_found` | Unknown id |
| 404 | `route_not_found` | No such route (the routes before `/v1` included) |
| 405 | `method_not_allowed` | A known path called with a method it does not support; with `Allow` listing the methods it does |
| 406 | `not_acceptable` | An `Accept` header that admits no JSON |
| 409 | `invalid_transition` | The reservation is already captured, released or expired |
| 409 | `reservation_expired` | Capture after the expiry time |
| 409 | `request_in_flight` | The first request with this key is still running after the wait; with `Retry-After` |
| 413 | `payload_too_large` | A body over 1 MiB |
| 415 | `unsupported_media_type` | Another `Content-Type` than the route's |
| 422 | `validation_failed` | A path parameter or body field fails its schema, or an unknown property; with `errors` |
| 422 | `invalid_amount`, `invalid_ttl` | Amount or TTL out of range |
| 422 | `capture_exceeds_reservation` | `captured_amount` larger than the reserved amount |
| 422 | `idempotency_key_reused` | The key was already used for a different request (other body or other operation) |
| 500 | `internal_error` | Anything unexpected; nothing was stored, so the same key can be retried |
| 503 | `service_unavailable` | `GET /health/ready` when PostgreSQL does not answer; with `Retry-After` |

## Design decisions and trade-offs

The three that would be expensive to reverse are also written up as decision records in [`.context/docs/adr/`](.context/docs/adr/README.md).

**Row lock, not a conditional update.** The alternative to `SELECT … FOR UPDATE` is a single statement such as `UPDATE accounts SET held = held + $1 WHERE id = $2 AND balance - held >= $1`, which holds the row lock for less time. I chose the explicit lock because an operation here writes several rows (account, reservation, ledger entry, idempotency outcome) that must agree, and because it keeps the rule in the domain model: the code reads the account, `Account.hold()` decides, and the error says how much was available. With the conditional update the rule moves into SQL, and a zero-row result does not tell "insufficient funds" from "no such account" without a second query. The cost is that writes to one account are serialized. For very hot accounts, the usual next steps are a conditional update, or splitting the balance into sub-accounts.

**Lock order.** Every write takes its locks in the same order: idempotency key, then account, then reservation. A capture first reads the reservation without a lock to learn its account, locks the account, then locks and re-reads the reservation. One fixed order is what keeps parallel captures, releases and sweeps free of deadlocks.

**Idempotency inside the operation's transaction.** The key is claimed with `INSERT … ON CONFLICT DO NOTHING`, not with "select, then insert if missing" (two requests can both see "missing"). When a second request with the same key arrives while the first is still running, PostgreSQL makes its insert wait on the unique index until the first commits; it then reads and replays the stored outcome. The trade-off: a duplicate waits for the original instead of getting an immediate "in progress" error. Transactions here last milliseconds, so waiting is simpler for clients. The wait is bounded, though: the claim runs under a `lock_timeout` (2 s by default), and a duplicate still waiting past it gets `409 request_in_flight` with `Retry-After`, so a stuck original cannot pile up waiting connections.

**Business rejections are stored too.** If a reserve fails with `insufficient_funds`, retrying it with the same key returns the same `402`, even after a top-up. Same key, same request, same answer; a new attempt takes a new key. A savepoint makes sure a rejected operation leaves no partial writes behind while its outcome is still recorded. Unexpected errors (a lost connection, a bug) roll back the whole transaction, key included, so the client can retry safely.

**The fingerprint covers the operation.** It is a SHA-256 of the operation name and its normalized parameters, so the same key sent to another endpoint, or used for a capture and then a release of the same reservation, is a `422 idempotency_key_reused`, not a replay.

**`json`, not `jsonb`, for stored outcomes.** `jsonb` reorders object keys. `json` keeps the text as written, so a replayed response is byte for byte the original (a replayed problem differs only in its `request_id`, which names the request that answered).

**Capture and release are a `PATCH`.** They change the reservation's status and amounts, so they are a JSON Merge Patch of the reservation rather than verbs in the path; each still runs as its own operation with its own fingerprint. The reasons, and the few places the API departs from the conventions, are in [ADR 0004](.context/docs/adr/0004-rest-resources-capture-and-release-as-a-patch.md).

**`READ COMMITTED` and locks, not `SERIALIZABLE`.** Serializable isolation would also prevent the overdraft, but it reports conflicts as serialization failures that every caller must retry. Explicit row locks make the contention point visible in the code and need no retry loop.

**Expiry in two places.** A sweep frees expired holds in small transactions; it is safe to run in every replica, because the row locks decide who expires a reservation and the loser sees it is no longer due. A capture also checks the expiry itself, so a late capture is refused even if the sweep is behind. A release after expiry is allowed: the client gives up the hold either way.

**The database as a backstop.** The domain enforces every rule, and the schema enforces the important ones again with `CHECK` constraints and triggers. The tests exercise both: the domain in unit tests, the triggers by writing SQL that tries to break them.

## Tests

```
test/unit/          domain: Money, Account, Reservation state machine, request fingerprint, config
test/integration/   real PostgreSQL, through the HTTP adapter
  lifecycle         every /v1 route: credit, read, reserve, capture and release through PATCH;
                    402, 404, a second capture (409); the old routes answering 404
  http-conventions  422 with JSON Pointers, 400, 406, 413, 415, ETag and 304, X-Request-Id,
                    the probes and the served OpenAPI document
  idempotency       replays (sequential and parallel, POST and PATCH), 422 on a different payload
                    or endpoint, 409 with Retry-After for a request in flight, stored rejections,
                    and a crash mid-operation that leaves the key retryable
  concurrency       50 parallel reserves on an account that affords 23: exactly 23 succeed;
                    a capture racing a release: exactly one wins
  expiry            sweep timing, late capture, final states untouched, four sweeps in parallel
  invariants        a seeded random workload of every operation, plus the database guards
  migrate           the schema built on an empty database; concurrent runs apply nothing twice
eslint-rules/       the local ESLint rules, through ESLint's RuleTester
scripts/            the context-surface export and check
```

Coverage is gated at 80% on lines, branches, functions and statements.

Every integration test ends by checking the ledger invariant on the whole database: no row in `account_discrepancies`, and each account's last `balance_after` equals its balance. Every response of the HTTP suite is also checked against the OpenAPI document: an undocumented status, header or property fails the test.

The race tests do not rely on luck. The parallel replay tests slow down the account lock by 50 ms, so the duplicates are certain to arrive while the original is in flight. Removing `FOR UPDATE` from the account lock makes the concurrency tests fail, and replacing the `ON CONFLICT` claim with a check-then-insert makes the parallel replay tests fail.

The integration suite drops and recreates a separate `<database>_test` database at the start of each run, so it never touches development data.

## Project layout

```
src/
  domain/            Money, Account, Reservation (state machine), errors: no imports at all
  application/       LedgerService (use cases + idempotency), ports, clock
  infrastructure/    pg pool and transactions, repositories, migration runner, config
  http/              Fastify routes under /v1, snake_case zod schemas, problem details, OpenAPI
  server.ts          composition root: HTTP server and the expiry sweep
migrations/          SQL schema
test/                Vitest: unit and integration projects
eslint-rules/        local readability rules, with tests
scripts/             export and check of the agent instruction files; the OpenAPI lint
.context/            context base: conventions, architecture, decisions, glossary
```

The application layer depends on repository interfaces (`ports.ts`), not on `pg`; the infrastructure layer implements them. The domain has no dependencies at all. These rules are not a convention only: `npm run check:architecture` (dependency-cruiser) fails on a layer violation or an import cycle.

## Running it

Requirements: Node.js 22 and Docker.

```bash
docker compose up -d --wait   # PostgreSQL 16 on localhost:5432
npm ci                        # also installs the git hooks
npm test                      # unit + tooling + integration (needs the database)
npm run test:unit             # domain only, no database
```

The quality gate, one command per CI job:

```bash
npm run lint                  # ESLint (sonarjs, TSDoc, readability; warnings fail), then the OpenAPI lint
npm run typecheck             # tsc, strict
npm run check:architecture    # layer rules and cycles (dependency-cruiser)
npm run check:unused          # unused files, exports, types, dependencies (knip)
npm run test:coverage         # all tests, 80% coverage on all four metrics
npm run check:context         # agent instruction files in sync with .context/docs/README.md
```

To run the API:

```bash
npm run migrate
npm start                     # http://localhost:3000, contract at /v1/openapi.json
```

| Variable | Default | Meaning |
|---|---|---|
| `DATABASE_URL` | `postgres://ledger:ledger@localhost:5432/ledger` | Database; the tests use the same server with a `_test` suffix on the name |
| `PORT` | `3000` | HTTP port |
| `SWEEP_INTERVAL_MS` | `5000` | How often the expiry sweep runs |

## Out of scope

- Authentication, per-client scoping of idempotency keys (keys are global here) and rate limiting
- Purging old idempotency keys (a scheduled `DELETE` by `created_at`)
- Multiple currencies; every amount is in one unit of credit
- Double-entry bookkeeping; the ledger records one side of each movement
- Listing endpoints (ledger history, reservations by account) and pagination
- A build step and container image for the API; it runs from source with `tsx`

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). The conventions, architecture notes and decision records live in [`.context/docs/`](.context/docs/README.md); security reports go through [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE) © Nícollas Frazão
