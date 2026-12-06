---
type: doc
name: data-flow
description: A request from HTTP to the ledger and back, and the expiry sweep
category: data-flow
generated: 2026-11-01
status: filled
scaffoldVersion: "2.0.0"
---

# Data flow

## A write (credit, reserve, capture, release)

Credit is `POST /v1/accounts/{id}/credits`, reserve is `POST /v1/reservations`, and capture and
release are the two transitions of `PATCH /v1/reservations/{id}` (`{ "status": "captured",
"captured_amount": n }` or `{ "status": "released" }`), dispatched by `status` to
`LedgerService.capture` or `LedgerService.release`.

```
HTTP request
  -> src/http/app.ts        Accept (406), Content-Type (415), Idempotency-Key (400 missing or malformed),
                            path and snake_case body validated (zod, 422 with JSON Pointers); nothing stored
                            the body is mapped to the camelCase input of the service
  -> LedgerService.<op>     input normalized: Money.positive(amount), ttl checked; invalid input throws, nothing stored
  -> idempotent()           BEGIN
                            INSERT idempotency_keys ... ON CONFLICT DO NOTHING   (lock_timeout = claimTimeoutMs)
                              still held by a running request after the timeout -> 409 request_in_flight, Retry-After
                              conflict: SELECT the stored record
                                same fingerprint      -> replay the stored outcome (Idempotent-Replayed: true)
                                different fingerprint -> 422 idempotency_key_reused
                              claimed:
                                SAVEPOINT
                                SELECT ... FROM accounts FOR UPDATE      (then the reservation, FOR UPDATE)
                                domain decides; LedgerError -> ROLLBACK TO SAVEPOINT, outcome = the error
                                UPDATE accounts / reservations, INSERT ledger_entries
                                UPDATE idempotency_keys SET outcome
                            COMMIT
  -> sendExecution()        outcome -> status code + snake_case resource (the account, or the reservation
                            with Location on 201), or a problem details document; the same outcome
                            always gives the same response, except the problem's request_id
```

Any error that is not a `LedgerError` (a lost connection, a bug) rolls back everything, key
included, and becomes a `500 internal_error`; the client can retry with the same key.

## A read

`GET /v1/accounts/{id}` and `GET /v1/reservations/{id}` read one row without a lock. The response
carries an `ETag` (a hash of the body) and `Cache-Control: private, no-cache`; an `If-None-Match`
naming it is answered `304` with no body. Reads are not idempotency-keyed: they have no effect to
protect.

## The probes

`GET /health/live` answers as long as the process does. `GET /health/ready` opens and commits an
empty transaction (`LedgerService.checkDatabase`); when PostgreSQL does not answer it is a
`503 service_unavailable` with `Retry-After`.

## The expiry sweep

`src/server.ts` calls `LedgerService.expireDue()` every `SWEEP_INTERVAL_MS` (default 5 s), never
two at once in one process:

1. one transaction lists up to 100 reservations with `status = 'reserved' AND expires_at <= now`;
2. for each, a transaction locks the account, then the reservation, re-checks that it is still due,
   marks it `expired` and lowers the account's `held`.

No ledger entry is written: a hold never changed the balance.

## Tables touched per operation

| Operation | accounts | reservations | ledger_entries | idempotency_keys |
| --- | --- | --- | --- | --- |
| credit | upsert, `balance +=` | — | `credit`, positive | claim + outcome |
| reserve | `held +=` | insert `reserved` | — | claim + outcome |
| capture | `held -=` reserved, `balance -=` captured | `captured` | `capture`, negative | claim + outcome |
| release | `held -=` reserved | `released` | — | claim + outcome |
| sweep | `held -=` reserved | `expired` | — | — |

## External integrations

None. PostgreSQL is the only dependency.
