import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { expectContractKept } from './contract.js';
import {
  capture,
  countRows,
  createTestContext,
  expectLedgerConsistent,
  fundedAccount,
  type HttpResult,
  interceptTransactions,
  newAccountId,
  newKey,
  post,
  problemOf,
  release,
  reservationOn,
  slowAccountLocks,
} from './helpers.js';

const ctx = createTestContext();
// Same database, but every transaction stays open 50 ms after locking the
// account: parallel duplicates are guaranteed to arrive while the first
// request is still in flight, which is the race under test.
const slow = createTestContext(slowAccountLocks(50));

afterEach(async () => {
  await expectLedgerConsistent(ctx.pool);
  expectContractKept();
});

/** Drops the request_id of a problem body, since it names the request that answered, replay or not. */
const withoutRequestId = (result: HttpResult): Record<string, unknown> => {
  const problem: Record<string, unknown> = { ...problemOf(result) };

  delete problem.request_id;

  return problem;
};

afterAll(async () => {
  await Promise.all([
    ctx.close(),
    slow.close(),
  ]);
});

const entriesOf = (accountId: string): Promise<number> =>
  countRows(
    ctx.pool,
    'SELECT 1 FROM ledger_entries WHERE account_id = $1',
    [accountId],
  );

const reservationsOf = (accountId: string): Promise<number> =>
  countRows(
    ctx.pool,
    'SELECT 1 FROM reservations WHERE account_id = $1',
    [accountId],
  );

describe('Idempotency-Key', () => {
  it('a retried credit is applied once and answered with the original response', async () => {
    const id = newAccountId();
    const key = newKey();

    const first = await post(
      ctx.app,
      `/v1/accounts/${id}/credits`,
      { amount: 500 },
      key,
    );

    const second = await post(
      ctx.app,
      `/v1/accounts/${id}/credits`,
      { amount: 500 },
      key,
    );

    const third = await post(
      ctx.app,
      `/v1/accounts/${id}/credits`,
      { amount: 500 },
      key,
    );

    expect(first.status).toBe(201);
    expect(first.replayed).toBe(false);

    for (const retry of [
      second,
      third,
    ]) {
      expect(retry.status).toBe(201);
      expect(retry.replayed).toBe(true);
      expect(retry.raw).toBe(first.raw);
    }

    expect(await entriesOf(id)).toBe(1);
    expect(await ctx.service.getAccount(id)).toMatchObject({ balance: 500 });
  });

  it('identical requests arriving at the same time produce one effect and one response', async () => {
    const id = await fundedAccount(
      ctx.app,
      1000,
    );

    const key = newKey();

    const responses = await Promise.all(
      Array.from(
        { length: 25 },
        () => post(
          slow.app,
          '/v1/reservations',
          {
            account_id: id,
            amount: 100,
          },
          key,
        ),
      ),
    );

    expect(responses.map((response) => response.status)).toEqual(Array(25).fill(201));
    expect(new Set(responses.map((response) => response.raw)).size).toBe(1);
    expect(responses.filter((response) => !response.replayed)).toHaveLength(1);
    expect(await reservationsOf(id)).toBe(1);

    expect(await ctx.service.getAccount(id)).toEqual({
      id,
      balance: 1000,
      held: 100,
      available: 900,
    });
  });

  it('a PATCH capture retried in parallel debits once', async () => {
    const id = await fundedAccount(
      ctx.app,
      1000,
    );

    const reservationId = await reservationOn(
      ctx.app,
      id,
      400,
    );

    const key = newKey();

    const responses = await Promise.all(
      Array.from(
        { length: 10 },
        () => capture(
          slow.app,
          reservationId,
          250,
          key,
        ),
      ),
    );

    expect(responses.every((response) => response.status === 200 && response.raw === responses[0]?.raw)).toBe(true);
    expect(await entriesOf(id)).toBe(2); // the top-up and one capture

    expect(await ctx.service.getAccount(id)).toEqual({
      id,
      balance: 750,
      held: 0,
      available: 750,
    });
  });

  it('the same key with a different payload is a 422 idempotency_key_reused and changes nothing', async () => {
    const id = await fundedAccount(
      ctx.app,
      1000,
    );

    const key = newKey();

    await post(
      ctx.app,
      '/v1/reservations',
      {
        account_id: id,
        amount: 100,
      },
      key,
    );

    const conflict = await post(
      ctx.app,
      '/v1/reservations',
      {
        account_id: id,
        amount: 101,
      },
      key,
    );

    expect(conflict.status).toBe(422);

    expect(problemOf(conflict)).toMatchObject({
      type: '/problems/idempotency-key-reused',
      code: 'idempotency_key_reused',
      key,
    });

    expect(await reservationsOf(id)).toBe(1);
    expect(await ctx.service.getAccount(id)).toMatchObject({ held: 100 });
  });

  it('the same key on another endpoint is a 422', async () => {
    const id = await fundedAccount(
      ctx.app,
      1000,
    );

    const key = newKey();

    await post(
      ctx.app,
      `/v1/accounts/${id}/credits`,
      { amount: 100 },
      key,
    );

    const conflict = await post(
      ctx.app,
      '/v1/reservations',
      {
        account_id: id,
        amount: 100,
      },
      key,
    );

    expect(conflict.status).toBe(422);
    expect(await reservationsOf(id)).toBe(0);
  });

  it('a business rejection is stored and replayed too; a new key is a new attempt', async () => {
    const id = await fundedAccount(
      ctx.app,
      100,
    );

    const key = newKey();

    const refused = await post(
      ctx.app,
      '/v1/reservations',
      {
        account_id: id,
        amount: 150,
      },
      key,
    );

    expect(refused.status).toBe(402);

    await post(
      ctx.app,
      `/v1/accounts/${id}/credits`,
      { amount: 100 },
    );

    const retried = await post(
      ctx.app,
      '/v1/reservations',
      {
        account_id: id,
        amount: 150,
      },
      key,
    );

    expect(retried.status).toBe(402);
    expect(retried.replayed).toBe(true);
    expect(withoutRequestId(retried)).toEqual(withoutRequestId(refused));

    const fresh = await post(
      ctx.app,
      '/v1/reservations',
      {
        account_id: id,
        amount: 150,
      },
    );

    expect(fresh.status).toBe(201);
  });

  it('an unexpected failure stores nothing, so the client can retry with the same key', async () => {
    let failNextAppend = false;

    const flaky = createTestContext(
      interceptTransactions((tx) => ({
        ledger: {
          append: (entry) => {
            if (!failNextAppend) {
              return tx.ledger.append(entry);
            }

            failNextAppend = false;

            return Promise.reject(new Error('connection reset'));
          },
        },
      })),
    );

    try {
      const id = newAccountId();
      const key = newKey();

      failNextAppend = true;

      const crashed = await post(
        flaky.app,
        `/v1/accounts/${id}/credits`,
        { amount: 300 },
        key,
      );

      expect(crashed.status).toBe(500);

      expect(problemOf(crashed)).toEqual({
        type: '/problems/internal-error',
        title: 'Internal error',
        status: 500,
        detail: 'internal error',
        code: 'internal_error',
        request_id: crashed.headers['x-request-id'],
      });

      expect(await countRows(
        ctx.pool,
        'SELECT 1 FROM idempotency_keys WHERE key = $1',
        [key],
      )).toBe(0);

      expect(await countRows(
        ctx.pool,
        'SELECT 1 FROM accounts WHERE id = $1',
        [id],
      )).toBe(0);

      const retried = await post(
        flaky.app,
        `/v1/accounts/${id}/credits`,
        { amount: 300 },
        key,
      );

      expect(retried.status).toBe(201);
      expect(retried.replayed).toBe(false);
      expect(await entriesOf(id)).toBe(1);
    } finally {
      await flaky.close();
    }
  });

  it('a retried PATCH replays the reservation it first answered, with Idempotent-Replayed', async () => {
    const id = await fundedAccount(
      ctx.app,
      1000,
    );

    const captured = await reservationOn(
      ctx.app,
      id,
      300,
    );

    const released = await reservationOn(
      ctx.app,
      id,
      200,
    );

    const captureKey = newKey();
    const releaseKey = newKey();

    const firstCapture = await capture(
      ctx.app,
      captured,
      120,
      captureKey,
    );

    const firstRelease = await release(
      ctx.app,
      released,
      releaseKey,
    );

    const retriedCapture = await capture(
      ctx.app,
      captured,
      120,
      captureKey,
    );

    const retriedRelease = await release(
      ctx.app,
      released,
      releaseKey,
    );

    expect(retriedCapture.status).toBe(200);
    expect(retriedCapture.replayed).toBe(true);
    expect(retriedCapture.raw).toBe(firstCapture.raw);
    expect(retriedRelease.status).toBe(200);
    expect(retriedRelease.replayed).toBe(true);
    expect(retriedRelease.raw).toBe(firstRelease.raw);
    expect(await entriesOf(id)).toBe(2);

    expect(await ctx.service.getAccount(id)).toEqual({
      id,
      balance: 880,
      held: 0,
      available: 880,
    });

    const otherAmount = await capture(
      ctx.app,
      captured,
      121,
      captureKey,
    );

    expect(otherAmount.status).toBe(422);
    expect(problemOf(otherAmount).code).toBe('idempotency_key_reused');
  });

  it('a replayed reservation keeps its Location', async () => {
    const id = await fundedAccount(
      ctx.app,
      100,
    );

    const key = newKey();

    const body = {
      account_id: id,
      amount: 10,
    };

    const first = await post(
      ctx.app,
      '/v1/reservations',
      body,
      key,
    );

    const retried = await post(
      ctx.app,
      '/v1/reservations',
      body,
      key,
    );

    expect(retried.replayed).toBe(true);
    expect(retried.headers.location).toBe(first.headers.location);
    expect(retried.raw).toBe(first.raw);
  });

  it('a duplicate that outwaits the claim timeout is a 409 with Retry-After, and its retry replays', async () => {
    // The original holds the account for 300 ms; a duplicate waits at most 50 ms for its key.
    const impatient = createTestContext(
      slowAccountLocks(300),
      { claimTimeoutMs: 50 },
    );

    try {
      const id = newAccountId();
      const key = newKey();

      const original = post(
        impatient.app,
        `/v1/accounts/${id}/credits`,
        { amount: 70 },
        key,
      );

      await new Promise((resolve) => setTimeout(
        resolve,
        100,
      ));

      const duplicate = await post(
        impatient.app,
        `/v1/accounts/${id}/credits`,
        { amount: 70 },
        key,
      );

      expect(duplicate.status).toBe(409);
      expect(duplicate.headers['retry-after']).toBe('1');

      expect(problemOf(duplicate)).toMatchObject({
        type: '/problems/request-in-flight',
        code: 'request_in_flight',
        key,
      });

      expect((await original).status).toBe(201);

      const retried = await post(
        impatient.app,
        `/v1/accounts/${id}/credits`,
        { amount: 70 },
        key,
      );

      expect(retried.status).toBe(201);
      expect(retried.replayed).toBe(true);
      expect(await entriesOf(id)).toBe(1);
    } finally {
      await impatient.close();
    }
  });
});
