# 0005. PostgreSQL through `pg` and plain SQL, without an ORM

- Status: accepted
- Date: 2026-12-09

## Context

The ledger keeps accounts, reservations, ledger entries and idempotency keys in PostgreSQL 16. Its
correctness rests on what happens inside the database: a row lock serializes the balance changes of
an account ([ADR 0001](0001-row-lock-for-balance-changes.md)), the idempotency key is claimed in the
operation's own transaction ([ADR 0002](0002-idempotency-in-the-operation-transaction.md)), and
amounts are integer minor units held as safe-integer numbers
([ADR 0003](0003-integer-minor-units-as-numbers.md)). The schema is one plain SQL migration,
`migrations/001_schema.sql`, with its guards (`CHECK` constraints, the state-machine trigger) on the
database side.

A reader of a money service will ask how the code reaches the database and why, because the access
layer decides whether the locks, the transaction boundary and the amount conversion are visible in
the code or hidden behind a library. `pg` alone gives a pool, clients and `query`; it maps nothing,
and returns `bigint` columns as strings unless told otherwise.

## Options

1. `pg` with SQL in `src/infrastructure/repositories.ts`, with row types declared at each query.
2. A type-safe query builder: Kysely, with types generated from the schema.
3. An ORM: Prisma, TypeORM, Drizzle or MikroORM.

## Decision

Option 1. Each reason points to code that exists:

- **The lock is in the query.** Balance changes are serialized with `SELECT ... FOR UPDATE` on the
  account and on the reservation (ADR 0001): `PgAccountRepository.lock` and
  `PgReservationRepository.lock` in `src/infrastructure/repositories.ts` say it in their SQL, rather than through an ORM's locking
  option that a reader has to know to look for.
- **The transaction boundary is explicit.** Each operation runs in one transaction with its
  idempotency record (ADR 0002). `PgTransactionRunner` in `src/infrastructure/database.ts` runs the
  work between `BEGIN` and `COMMIT` on one pooled client, and the repositories take a `Queryable`
  (`src/infrastructure/queryable.ts`: the pool or the transaction's client). The boundary is in the
  use case's adapter, not in an ORM's unit of work.
- **Upserts are plain SQL.** An account is created with `INSERT ... ON CONFLICT (id) DO NOTHING`, and
  an idempotency key is claimed the same way, `ON CONFLICT (key) DO NOTHING`.
- **Amounts are mapped by hand.** Amounts are integer minor units (ADR 0003). `bigint` is parsed
  into a safe integer by `parseInt8` in `src/infrastructure/database.ts`, and `toAccount` and
  `toReservation` build `Money` from the row; no ORM type conversion sits in between.
- **Nothing to map.** The schema is one migration, and the domain has no entities mapped to tables:
  `Account` and `Reservation` are restored from rows by the repositories. An ORM's mapping, identity
  map and change tracking would add a dependency and nothing the code uses.

**Why not option 2 now.** Kysely keeps SQL-shaped queries, `FOR UPDATE` and `ON CONFLICT` included,
and would type the rows from the schema. Moving to it would rewrite the repositories without
changing behaviour. It is the path to take if hand-written row types start to hurt: more tables,
more columns, or a column renamed and missed until the integration tests run.

**Why not option 3.** Every reason above is something an ORM hides or reshapes: the lock behind an
option, the transaction behind a unit of work, the amount behind a type conversion, and a mapping
layer the domain does not need.

## Consequences

- Row types are declared by hand (`db.query<AccountRow>(...)`) and are not checked against the
  schema by the compiler. A renamed column is caught by the integration tests against PostgreSQL
  ([testing-strategy.md](../testing-strategy.md)), which run on every pull request.
- Mapping a row to a domain object (`toAccount`, `toReservation`) is code to write and test.
- Reversing it means moving `src/infrastructure/repositories.ts` to Kysely (or another library)
  behind the same ports in `src/application/ports.ts`; the domain and the use cases do not change.
  It opens no gap in [tech-debt.md](../tech-debt.md).
