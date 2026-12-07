import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { expect, inject } from 'vitest';
import type { Clock } from '../../src/application/clock.js';
import { LedgerService } from '../../src/application/ledger-service.js';
import type { Transaction, TransactionRunner } from '../../src/application/ports.js';
import { createPool, PgTransactionRunner, type TransactionRunnerOptions } from '../../src/infrastructure/database.js';
import { buildApp } from '../../src/http/app.js';
import { watchContract } from './contract.js';

/** A clock the test moves by hand. Starts at the real current time. */
class FakeClock implements Clock {
  private current = new Date();

  /** Returns the fake current time. */
  now(): Date {
    return new Date(this.current);
  }

  /** Moves the fake time forward. */
  advanceSeconds(seconds: number): void {
    this.current = new Date(this.current.getTime() + seconds * 1000);
  }
}

/** Everything one test file needs: a pool on the test database, a service on a fake clock, and the HTTP app. */
export interface TestContext {
  pool: pg.Pool;
  runner: PgTransactionRunner;
  clock: FakeClock;
  service: LedgerService;
  app: FastifyInstance;
  close(): Promise<void>;
}

/**
 * Builds a {@link TestContext} on the database the global setup prepared.
 *
 * @remarks
 * Every response of its app is checked against the OpenAPI document; each
 * file asserts the result with `expectContractKept`.
 *
 * @param wrapRunner - Optionally decorates the transaction runner, to inject failures or delays.
 * @param runnerOptions - Overrides of the transaction runner's options, such as a short claim timeout.
 */
export function createTestContext(
  wrapRunner?: (runner: TransactionRunner) => TransactionRunner,
  runnerOptions: Partial<TransactionRunnerOptions> = {},
): TestContext {
  const pool = createPool(
    inject('databaseUrl'),
    20,
  );

  const runner = new PgTransactionRunner(
    pool,
    runnerOptions,
  );

  const clock = new FakeClock();

  const service = new LedgerService(
    wrapRunner ? wrapRunner(runner) : runner,
    clock,
  );

  const app = buildApp(service);

  watchContract(app);

  return {
    pool,
    runner,
    clock,
    service,
    app,
    close: async () => {
      await app.close();
      await pool.end();
    },
  };
}

/**
 * Wraps a runner so a test can replace parts of every transaction, for
 * instance to inject a failure or slow a step down and widen a race window.
 */
export function interceptTransactions(
  override: (tx: Transaction) => Partial<Transaction>,
): (runner: TransactionRunner) => TransactionRunner {
  return (runner) => ({
    transaction: (work) =>
      runner.transaction((tx) =>
        work({
          accounts: tx.accounts,
          reservations: tx.reservations,
          ledger: tx.ledger,
          idempotency: tx.idempotency,
          savepoint: (inner) => tx.savepoint(inner),
          ...override(tx),
        })),
  });
}

/** Makes every account lock take `delayMilliseconds` longer, so concurrent requests overlap for sure. */
export const slowAccountLocks = (delayMilliseconds: number): ((runner: TransactionRunner) => TransactionRunner) =>
  interceptTransactions((tx) => ({
    accounts: {
      find: (id) => tx.accounts.find(id),
      ensureExists: (id) => tx.accounts.ensureExists(id),
      save: (account) => tx.accounts.save(account),
      lock: async (id) => {
        const account = await tx.accounts.lock(id);

        await new Promise((resolve) => setTimeout(
          resolve,
          delayMilliseconds,
        ));

        return account;
      },
    },
  }));

/** Generates a fresh account id, so tests never share an account. */
export const newAccountId = (): string => `acct-${randomUUID()}`;

/** Generates a fresh Idempotency-Key. */
export const newKey = (): string => randomUUID();

/** What {@link post}, {@link patch} and {@link get} return. */
export interface HttpResult {
  status: number;
  body: Record<string, unknown>;
  raw: string;
  replayed: boolean;
  headers: Record<string, string | string[] | number | undefined>;
}

/** The body of a problem details response, as the tests read it. */
export interface ProblemBody {
  type: string;
  title: string;
  status: number;
  detail: string;
  code: string;
  request_id: string;
  errors?: {
    pointer?: string;
    parameter?: string;
    detail: string;
  }[];
  [extension: string]: unknown;
}

/** Reads a problem body. */
export const problemOf = (result: HttpResult): ProblemBody => result.body as unknown as ProblemBody;

async function send(
  app: FastifyInstance,
  request: {
    method: 'GET' | 'POST' | 'PATCH';
    url: string;
    headers: Record<string, string>;
    payload?: string;
  },
): Promise<HttpResult> {
  const response = await app.inject(request);

  return {
    status: response.statusCode,
    body: response.body === '' ? {} : response.json<Record<string, unknown>>(),
    raw: response.body,
    replayed: response.headers['idempotent-replayed'] === 'true',
    headers: response.headers,
  };
}

function writeHeaders(
  contentType: string,
  key: string | null,
  body: unknown,
): Record<string, string> {
  return {
    ...(body === undefined ? {} : { 'content-type': contentType }),
    ...(key === null ? {} : { 'idempotency-key': key }),
  };
}

/**
 * POSTs JSON through the app with an Idempotency-Key.
 *
 * @param app - The app under test.
 * @param url - The path to post to.
 * @param body - The JSON body; `undefined` sends none.
 * @param key - The key to send; a fresh one by default, `null` to send none.
 */
export function post(
  app: FastifyInstance,
  url: string,
  body: unknown,
  key: string | null = newKey(),
): Promise<HttpResult> {
  return send(
    app,
    {
      method: 'POST',
      url,
      headers: writeHeaders(
        'application/json',
        key,
        body,
      ),
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    },
  );
}

/**
 * PATCHes a JSON Merge Patch through the app with an Idempotency-Key.
 *
 * @param app - The app under test.
 * @param url - The path to patch.
 * @param body - The merge patch.
 * @param key - The key to send; a fresh one by default, `null` to send none.
 */
export function patch(
  app: FastifyInstance,
  url: string,
  body: unknown,
  key: string | null = newKey(),
): Promise<HttpResult> {
  return send(
    app,
    {
      method: 'PATCH',
      url,
      headers: writeHeaders(
        'application/merge-patch+json',
        key,
        body,
      ),
      payload: JSON.stringify(body),
    },
  );
}

/** GETs through the app, with optional request headers. */
export function get(
  app: FastifyInstance,
  url: string,
  headers: Record<string, string> = {},
): Promise<HttpResult> {
  return send(
    app,
    {
      method: 'GET',
      url,
      headers,
    },
  );
}

/** Captures a reservation through `PATCH /v1/reservations/{id}`. */
export const capture = (
  app: FastifyInstance,
  reservationId: string,
  amount: number,
  key: string | null = newKey(),
): Promise<HttpResult> => patch(
  app,
  `/v1/reservations/${reservationId}`,
  {
    status: 'captured',
    captured_amount: amount,
  },
  key,
);

/** Releases a reservation through `PATCH /v1/reservations/{id}`. */
export const release = (
  app: FastifyInstance,
  reservationId: string,
  key: string | null = newKey(),
): Promise<HttpResult> => patch(
  app,
  `/v1/reservations/${reservationId}`,
  { status: 'released' },
  key,
);

/** Opens an account with `amount` credits and returns its id. */
export async function fundedAccount(
  app: FastifyInstance,
  amount: number,
): Promise<string> {
  const id = newAccountId();

  const { status } = await post(
    app,
    `/v1/accounts/${id}/credits`,
    { amount },
  );

  expect(status).toBe(201);

  return id;
}

/** Reserves `amount` on an account, expects it to succeed, and returns the reservation id. */
export async function reservationOn(
  app: FastifyInstance,
  accountId: string,
  amount: number,
  ttlSeconds?: number,
): Promise<string> {
  const response = await post(
    app,
    '/v1/reservations',
    {
      account_id: accountId,
      amount,
      ...(ttlSeconds === undefined ? {} : { ttl_seconds: ttlSeconds }),
    },
  );

  expect(response.status).toBe(201);

  return response.body.id as string;
}

/** Counts the rows `sql` returns. */
export async function countRows(
  pool: pg.Pool,
  sql: string,
  params: unknown[],
): Promise<number> {
  const { rows } = await pool.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM (${sql}) AS counted`,
    params,
  );

  return rows[0]?.count ?? 0;
}

/**
 * Checks the ledger invariant against the whole database: every
 * account's balance equals the sum of its ledger entries, its held amount
 * equals the sum of its active reservations, and its last entry's
 * balance_after is its balance.
 */
export async function expectLedgerConsistent(pool: pg.Pool): Promise<void> {
  const { rows: discrepancies } = await pool.query('SELECT * FROM account_discrepancies');
  expect(discrepancies).toEqual([]);

  const { rows: staleSnapshots } = await pool.query(`
    SELECT a.id FROM accounts a
    JOIN LATERAL (
      SELECT balance_after FROM ledger_entries e WHERE e.account_id = a.id ORDER BY e.id DESC LIMIT 1
    ) last ON true
    WHERE last.balance_after <> a.balance`);

  expect(staleSnapshots).toEqual([]);
}
