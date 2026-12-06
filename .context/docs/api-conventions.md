---
type: doc
name: api-conventions
description: Normative REST conventions for every HTTP API — resources, methods, status codes, errors, pagination, idempotency, concurrency, versioning and the OpenAPI contract
category: architecture
generated: 2026-12-06
status: filled
scaffoldVersion: "2.0.0"
---

# API conventions

**Normative.** Every HTTP route of reserve-capture-ledger follows these rules. A route that cannot follow one
records why in an ADR before it is merged, and the ADR is linked from the route's OpenAPI
description. Reviewers reject a route that breaks a rule without one.

## This API

The base URL is the host the service listens on (`http://localhost:3000` in development); the
contract is served at `/v1/openapi.json`, generated from the zod schemas in `src/http/schemas.ts`
by `src/http/openapi.ts`, and linted by `npm run lint`.

| Resource | Routes | Notes |
| --- | --- | --- |
| Account | `GET /v1/accounts/{id}` | Opened by its first credit; `id` is chosen by the client |
| Credit | `POST /v1/accounts/{id}/credits` | A ledger entry, not addressable: answers `201` with the account after the credit |
| Reservation | `POST /v1/reservations`, `GET /v1/reservations/{id}`, `PATCH /v1/reservations/{id}` | Capture and release are a `PATCH` of `status` |
| Contract | `GET /v1/openapi.json` | The OpenAPI 3.1 document |
| Probes | `GET /health/live`, `GET /health/ready` | Operational, outside `/v1` |

Every write requires `Idempotency-Key`. Problem codes and their statuses live in one catalog,
`PROBLEMS` in `src/http/problems.ts`, which the OpenAPI document and the README's error table
follow.

Exceptions, all recorded in
[ADR 0004](adr/0004-rest-resources-capture-and-release-as-a-patch.md) and linked from the OpenAPI
descriptions of the routes they touch:

- no credential and no tenant, so no `401`/`403`, keys are global and there are no rate-limit
  headers (out of scope, [tech-debt.md](tech-debt.md) TD-01);
- amounts carry no `currency`: there is one unit of credit (TD-05);
- the credit `POST` answers the account and no `Location`;
- `PATCH /v1/reservations/{id}` does not honour `If-Match`;
- a replayed problem carries the `request_id` of the replay, not of the first request;
- idempotency keys are kept indefinitely (TD-02).


## Resources and URLs

- A URL names a **resource**, never an action. Collections are plural nouns in kebab-case:
  `/v1/messages`, `/v1/message-batches`, `/v1/webhooks`. A path segment that is only a folder
  (`/v1/webhooks/endpoints`, where `GET /v1/webhooks` would have nothing to return) is not allowed:
  name the resource itself.
- An item is addressed by its id under its collection: `/v1/messages/{id}`. Ids are opaque strings;
  clients must not parse them.
- Nest only for ownership, at most two levels below a top collection:
  `/v1/webhooks/{id}/deliveries/{delivery_id}/attempts`. A relation that is not ownership is a
  filter (`/v1/messages?batch_id=…`), not a path.
- A singleton that belongs to the caller has a singular name: `/v1/me`, `/v1/account`.
- The tenant comes from the credential, never from the URL. A resource of another tenant answers
  **404**, exactly like one that does not exist.
- No personal data (an e-mail address, a phone number, a document number) in a path or a query
  string: URLs end up in access logs, proxies and browser history. Address the record by its id, and
  send personal data in the body.
- Every public route is under a major version prefix, `/v1`. Operational routes (`/health/live`,
  `/health/ready`, `/metrics`) are outside it and outside the public contract.

## Actions without verbs

An operation that is not plain CRUD is modelled, in this order of preference:

1. **A field it changes**, with `PATCH`: archiving a template is
   `PATCH /v1/templates/{id}` with `{ "status": "archived" }`; capturing a reservation is
   `PATCH /v1/reservations/{id}` with `{ "status": "captured", "captured_amount": 150 }`.
2. **A resource it creates**, with `POST` to a noun collection: retrying a delivery is
   `POST /v1/webhooks/{id}/deliveries/{delivery_id}/attempts`; refunding a payment is
   `POST /v1/payments/{id}/refunds`; rotating a secret is
   `POST /v1/webhooks/{id}/secret-rotations`.
3. **A computation that stores nothing**, with `POST` to a noun that names its result, answering
   200: `POST /v1/templates/{id}/previews`.

A verb in the path (`/send`, `/archive`, `/rotate`) needs an ADR.

## Methods and status codes

| Method | Use | Success |
| --- | --- | --- |
| `GET` | Read; safe and cacheable | `200` (`304` on `If-None-Match`) |
| `POST` | Create in a collection, or run an operation (above) | `201` with `Location` and the resource; `202` with `Location` of a status resource when the work finishes later; `200` for a computation |
| `PUT` | Replace or create at a known URL; idempotent | `200` replaced, `201` created |
| `PATCH` | Partial update with JSON Merge Patch (`application/merge-patch+json`, RFC 7396) | `200` with the resource |
| `DELETE` | Remove; idempotent in effect | `204`; an unknown id is `404` |

Errors use the narrowest code that fits:

| Code | When |
| --- | --- |
| `400` | The request cannot be read: invalid JSON, a malformed header or query string, a required `Idempotency-Key` missing |
| `401` | No credential or an invalid one; with `WWW-Authenticate` |
| `402` | The account lacks the balance or credit the operation costs |
| `403` | A valid credential without permission for this operation |
| `404` | The resource does not exist **or belongs to another tenant** |
| `405` | The method is not supported here; with `Allow` |
| `406` | No representation for the `Accept` header |
| `409` | A conflict with the resource's current state (an invalid transition, a request in flight under the same `Idempotency-Key`) |
| `410` | The resource existed and was removed on purpose (an expired reservation, when the API keeps a tombstone) |
| `412` | `If-Match` does not match the current `ETag` |
| `413` | The body is over the documented limit |
| `415` | An unsupported `Content-Type` |
| `422` | Readable but invalid: a field fails validation, a business rule refuses it, an `Idempotency-Key` reused with another body |
| `428` | `If-Match` required and missing |
| `429` | Over the rate limit; with `Retry-After` |
| `500` | A bug. Never used on purpose |
| `503` | Temporarily refusing (a dependency down, load shedding); with `Retry-After` |

Never `200` with an error in the body, and never `207`.

## Errors

Every error is a **problem details** document (RFC 9457), `Content-Type: application/problem+json`:

```json
{
  "type": "/problems/insufficient-funds",
  "title": "Insufficient funds",
  "status": 422,
  "detail": "The account has 120 credits available and the message costs 150.",
  "instance": "/v1/messages",
  "code": "insufficient_funds",
  "request_id": "01J…",
  "errors": [
    { "pointer": "/items/3/recipient", "detail": "Not a valid E.164 number." }
  ]
}
```

- `type` is a stable URI per kind of problem (relative to the API's base URL), documented in the
  OpenAPI document. `code` is the same
  identifier in snake_case, for clients that switch on it.
- Validation failures list every invalid field in `errors`, each with a JSON Pointer (RFC 6901) into
  the request body, or a `parameter` name for the query string and headers.
- No stack trace, SQL or internal identifier ever reaches a response. A `500` carries only the
  `request_id`.

## Representations

- JSON, with every property name in **snake_case**, in every repository and every stack (see
  [Case](#case)).
- Timestamps in RFC 3339, in UTC, with a `Z` (`2026-12-05T21:43:07Z`); dates without time as
  `YYYY-MM-DD`.
- Money in integer minor units with an ISO 4217 currency, never a float:
  `{ "amount": 1250, "currency": "BRL" }`.
- Enumerations are lowercase strings, snake_case when they have more than one word (`policy_block`).
  Clients must accept values they do not know yet.
- A single resource is returned bare, with no envelope. A collection is
  `{ "data": [ … ], "next_cursor": "…" }`.
- An absent optional value is `null` in responses, not a missing property.
- Requests are strict: an unknown property is a `422`, so a typo never passes silently.

## Case

One rule per place, the same in every repository:

| Where | Case | Example |
| --- | --- | --- |
| Path segments | kebab-case, plural nouns | `/v1/message-batches`, `/v1/webhooks/{id}/secret-rotations` |
| Path parameters | snake_case | `{delivery_id}` |
| Query parameters | snake_case, named after the field they filter | `?batch_id=…&created_from=…` |
| JSON properties, in requests, responses and webhook bodies | snake_case | `created_at`, `next_cursor`, `webhook_ids` |
| Enumeration values and error `code` | lowercase snake_case | `delivered`, `policy_block`, `insufficient_funds` |
| Event types | `<resource>.<status>`, each part snake_case | `message.delivered`, `message.inbound` |
| Problem `type` URIs | kebab-case, as any URL | `/problems/insufficient-funds` |
| Headers | Hyphenated-Title-Case | `Idempotency-Key`, `X-Webhook-Signature` |

TypeScript code keeps its own case (`camelCase` values, `PascalCase` types). The HTTP layer maps
names at the edge: the request and response schemas are written in snake_case and `src/http/`
converts them, so no snake_case name reaches the domain and no camelCase name reaches a client.

## Collections

- **Cursor pagination**: `?limit=` (default 50, maximum 200) and `?cursor=`. The cursor is opaque. The
  next page is in `next_cursor` and in a `Link: <…>; rel="next"` header; the last page has
  `next_cursor: null`.
- The order is stable and documented, with the id as the tie-breaker. No total count by default:
  counting a large table on every page does not scale.
- Filters are query parameters named after the field (`?status=failed&channel=sms`); ranges use
  `_from` and `_to` suffixes (`?created_from=…&created_to=…`). Sorting is `?sort=created_at` or
  `?sort=-created_at`.

## Idempotency

- Every `POST` that creates something, and every `POST` or `PATCH` that moves money, accepts an
  `Idempotency-Key` header (the IETF
  httpapi draft). Where a duplicate is costly (a charge, a message sent), the key is **required**.
- The same key and the same body replay the first response, status and body included.
- The same key with another body is `422`. A request still in flight under the same key is `409` with
  `Retry-After`.
- Keys are scoped to the tenant and kept for at least 24 hours; the OpenAPI document states how long.

## Concurrency and caching

- A single resource carries an `ETag`. `GET` honours `If-None-Match` with `304`.
- `PUT`, `PATCH` and `DELETE` honour `If-Match` and answer `412` when it does not match. Resources
  that people edit by hand (configuration, templates) **require** it and answer `428` without it.
- Responses with tenant data send `Cache-Control: private, no-store` unless the OpenAPI document says
  otherwise.

## Content negotiation

- Requests with a body send `Content-Type: application/json` (`application/merge-patch+json` for
  `PATCH`); anything else is `415`.
- Another format of the same resource is chosen with `Accept`, not with an extension in the path:
  `GET /v1/reports/deliveries` with `Accept: text/csv`. An unsupported `Accept` is `406`.

## Rate limits and load

- Responses carry the IETF httpapi `RateLimit-Policy` and `RateLimit` headers.
- Over the limit is `429`; shedding load is `503`. Both send `Retry-After`.

## Long-running and bulk work

- Work that finishes later answers `202` with `Location` pointing at a resource whose `status` the
  client can read, and, where the API has webhooks, an event when it ends.
- A bulk request is a resource of its own: `POST /v1/message-batches` answers `201` with the batch,
  which lists the result of each item; `GET /v1/message-batches/{id}` reads it again.

## Outgoing webhooks

Every repository that sends webhooks uses the same request shape, so one receiver works for all of
them:

- the body is `{ "id", "event", "created_at", "data" }`;
- the headers are `X-Webhook-Id` (the same on every attempt, for deduplication), `X-Webhook-Event`,
  `X-Webhook-Attempt` and `X-Webhook-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">`;
- during a secret rotation the signature carries one `v1` entry per secret, and a receiver accepts
  the request when any entry matches;
- receivers reject a timestamp older than five minutes and compare digests in constant time.

## Tracing

- Every response carries `X-Request-Id`, taken from the request when the caller sent a valid one,
  generated otherwise. Problem details repeat it as `request_id`.
- W3C `traceparent` is propagated when the service traces.

## Evolution

- Inside `/v1` only additive changes: a new route, a new optional request field, a new response field
  or enum value. Clients must ignore what they do not know.
- Anything else is a new major version. A route on its way out sends `Deprecation` (RFC 9745) and
  `Sunset` (RFC 8594) headers and a `Link` to its replacement, for at least one minor release.

## The contract

- The OpenAPI 3.1 document is generated from the same schemas that validate requests (zod), so the
  contract and the code cannot drift. It is served at `/v1/openapi.json`.
- The gate lints it, and a test validates every response of the HTTP test suite against it: an
  undocumented status, header or field fails the build.
- Every route documents its errors, with their `type`, and its examples.

