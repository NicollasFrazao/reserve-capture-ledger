# 0004. REST resources: capture and release as a PATCH of the reservation

- Status: accepted
- Date: 2026-12-06

## Context

The first version of the API had verbs in its paths (`POST /reservations/{id}/capture`,
`POST /reservations/{id}/release`), camelCase JSON, its own error shape
(`{ "error": { "code", "message", "details" } }`) and no version prefix. Every repository with an
HTTP API now follows the normative [api-conventions](../api-conventions.md) of the .context
template, and message-gateway is about to become the first client. The service is at 0.1.0 with no
client yet, so the old routes can go without a deprecation period.

Capturing and releasing are the two ways a reservation leaves `reserved`. Each changes fields of the
reservation (its `status`, `captured_amount`, `released_amount`, `finalized_at`) and, through the
same transaction, the account's balance and the ledger. Neither creates anything a client would
read on its own: a capture appends one ledger entry, a release appends none.

## Options

1. **Keep the verbs** (`POST /v1/reservations/{id}/capture`), with an ADR exception per verb.
2. **A sub-resource per action** (`POST /v1/reservations/{id}/captures`), as if a capture were a
   thing with its own URL.
3. **A `PATCH` of the reservation** with JSON Merge Patch: `{ "status": "captured",
   "captured_amount": n }` or `{ "status": "released" }`.

## Decision

Option 3, the conventions' first preference for an action: it changes fields, so it is a `PATCH`.

- Option 1 needs an exception for the most common operation of the API.
- Option 2 invents resources nobody reads: there is at most one capture per reservation, and its
  result is the reservation itself; `GET /v1/reservations/{id}/captures` would have nothing to add.
- With option 3 the reservation is the only resource a client follows from `POST` to final state.
  The request body is validated as a discriminated union on `status`: `captured_amount` is required
  with `captured` and refused otherwise, any other status or property is a 422. Each branch keeps
  its own operation in `LedgerService` (`capture`, `release`), so the fingerprint of an
  `Idempotency-Key` still tells a capture from a release.

The rest of the API follows the conventions as written: `/v1` prefix, snake_case properties
mapped to the camelCase of the code in `src/http/`, problem details (RFC 9457) for every error,
`402` for insufficient funds, `422` for validation and for a key reused with another body, `ETag`
and `304` on reads, `X-Request-Id` on every response, an OpenAPI 3.1 document generated from the zod
schemas and served at `/v1/openapi.json`.

Where the API does not follow a rule, this record is the reason, linked from the OpenAPI
description of the routes it touches:

- **No credential, no tenant, no rate limit.** Authentication is out of scope
  ([tech-debt.md](../tech-debt.md) TD-01): there is no `401`/`403`, idempotency keys are global, and
  no `RateLimit` headers are sent.
- **Amounts without `currency`.** There is one unit of credit (TD-05); a `currency` property that
  can only have one value would be noise.
- **A credit answers the account, without `Location`.** A credit is a ledger entry, not a resource
  with a URL (there is no ledger listing, TD-07). The client wants the balance after it, so
  `POST /v1/accounts/{id}/credits` answers `201` with the account.
- **`PATCH /v1/reservations/{id}` does not honour `If-Match`.** A reservation accepts exactly one
  change, out of `reserved`, and the row lock and the state machine already refuse a second one
  with a `409`. A lost update cannot happen, and checking an `ETag` would turn the replay of a
  successful `PATCH` (whose reservation has changed since) into a `412`.
- **A replayed problem carries the replay's `request_id`.** The stored outcome is the error, not
  the HTTP response; `request_id` names the request that answered, so the logs of a replay can be
  found. Everything else, status included, is the first response.
- **Idempotency keys are kept indefinitely**, not 24 hours (TD-02); the OpenAPI document says so.
- **A duplicate waits before it is a `409`.** The conventions answer a request still in flight
  under the same key with `409` and `Retry-After`. Here a duplicate first waits for the original,
  as [ADR 0002](0002-idempotency-in-the-operation-transaction.md) decided, but for at most
  `claimTimeoutMs` (2 s by default, a `lock_timeout` on the claim); past it, the answer is `409
  request_in_flight` with `Retry-After: 1`, and nothing is stored.

## Consequences

- Clients send `Content-Type: application/merge-patch+json` for the `PATCH`; another media type is
  a `415`.
- Moving a reservation to a status the API does not let clients set (`expired`, `reserved`) is a
  `422`, not a `409`: the request is invalid whatever the reservation's state.
- A new transition (say, a partial release) is a new value of `status` and a new branch of the
  union, not a new route.
- Reversing it means a `/v2` with verb routes; inside `/v1` only additive changes are allowed.
