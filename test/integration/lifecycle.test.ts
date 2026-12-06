import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { expectContractKept } from './contract.js';
import {
  capture,
  createTestContext,
  expectLedgerConsistent,
  fundedAccount,
  get,
  newAccountId,
  post,
  problemOf,
  release,
  reservationOn,
} from './helpers.js';

const ctx = createTestContext();

afterEach(async () => {
  await expectLedgerConsistent(ctx.pool);
  expectContractKept();
});

afterAll(async () => {
  await ctx.close();
});

describe('accounts', () => {
  it('POST /v1/accounts/{id}/credits opens the account and answers 201 with the account after the credit', async () => {
    const id = newAccountId();

    const credited = await post(
      ctx.app,
      `/v1/accounts/${id}/credits`,
      { amount: 1000 },
    );

    expect(credited.status).toBe(201);

    expect(credited.body).toEqual({
      id,
      balance: 1000,
      held: 0,
      available: 1000,
    });

    const again = await post(
      ctx.app,
      `/v1/accounts/${id}/credits`,
      { amount: 500 },
    );

    expect(again.body).toMatchObject({
      balance: 1500,
      available: 1500,
    });
  });

  it('GET /v1/accounts/{id} answers 200 with the account and an ETag', async () => {
    const id = await fundedAccount(
      ctx.app,
      1000,
    );

    const read = await get(
      ctx.app,
      `/v1/accounts/${id}`,
    );

    expect(read.status).toBe(200);

    expect(read.body).toEqual({
      id,
      balance: 1000,
      held: 0,
      available: 1000,
    });

    expect(read.headers.etag).toMatch(/^"[\w-]+"$/);
    expect(read.headers['cache-control']).toBe('private, no-cache');
  });
});

describe('reservations', () => {
  it('POST /v1/reservations answers 201 with Location and the reservation, and holds the amount', async () => {
    const id = await fundedAccount(
      ctx.app,
      1000,
    );

    const reserved = await post(
      ctx.app,
      '/v1/reservations',
      {
        account_id: id,
        amount: 300,
        ttl_seconds: 60,
      },
    );

    expect(reserved.status).toBe(201);
    const reservationId = reserved.body.id as string;
    expect(reserved.headers.location).toBe(`/v1/reservations/${reservationId}`);

    expect(reserved.body).toMatchObject({
      account_id: id,
      amount: 300,
      status: 'reserved',
      captured_amount: null,
      released_amount: null,
      finalized_at: null,
    });

    const createdAt = Date.parse(reserved.body.created_at as string);
    expect(Date.parse(reserved.body.expires_at as string) - createdAt).toBe(60_000);

    expect((await get(
      ctx.app,
      `/v1/accounts/${id}`,
    )).body).toEqual({
      id,
      balance: 1000,
      held: 300,
      available: 700,
    });
  });

  it('GET /v1/reservations/{id} answers 200 with the reservation and an ETag', async () => {
    const id = await fundedAccount(
      ctx.app,
      100,
    );

    const reservationId = await reservationOn(
      ctx.app,
      id,
      40,
    );

    const read = await get(
      ctx.app,
      `/v1/reservations/${reservationId}`,
    );

    expect(read.status).toBe(200);

    expect(read.body).toMatchObject({
      id: reservationId,
      account_id: id,
      amount: 40,
      status: 'reserved',
    });

    expect(read.headers.etag).toMatch(/^"[\w-]+"$/);
  });

  it('a PATCH to captured charges captured_amount, frees the rest and answers 200 with the reservation', async () => {
    const id = await fundedAccount(
      ctx.app,
      1000,
    );

    const reservationId = await reservationOn(
      ctx.app,
      id,
      300,
    );

    const captured = await capture(
      ctx.app,
      reservationId,
      120,
    );

    expect(captured.status).toBe(200);

    expect(captured.body).toMatchObject({
      id: reservationId,
      status: 'captured',
      amount: 300,
      captured_amount: 120,
      released_amount: 180,
    });

    expect(captured.body.finalized_at).toEqual(expect.any(String));

    expect((await get(
      ctx.app,
      `/v1/accounts/${id}`,
    )).body).toEqual({
      id,
      balance: 880,
      held: 0,
      available: 880,
    });
  });

  it('a PATCH to captured with the whole amount captures all of it', async () => {
    const id = await fundedAccount(
      ctx.app,
      100,
    );

    const reservationId = await reservationOn(
      ctx.app,
      id,
      100,
    );

    const captured = await capture(
      ctx.app,
      reservationId,
      100,
    );

    expect(captured.body).toMatchObject({
      captured_amount: 100,
      released_amount: 0,
    });
  });

  it('a PATCH to released frees the whole hold, debits nothing and answers 200 with the reservation', async () => {
    const id = await fundedAccount(
      ctx.app,
      500,
    );

    const reservationId = await reservationOn(
      ctx.app,
      id,
      200,
    );

    const released = await release(
      ctx.app,
      reservationId,
    );

    expect(released.status).toBe(200);

    expect(released.body).toMatchObject({
      id: reservationId,
      status: 'released',
      captured_amount: null,
      released_amount: 200,
    });

    expect((await get(
      ctx.app,
      `/v1/accounts/${id}`,
    )).body).toMatchObject({
      balance: 500,
      held: 0,
    });
  });

  it('a second capture is a 409 invalid_transition', async () => {
    const id = await fundedAccount(
      ctx.app,
      100,
    );

    const reservationId = await reservationOn(
      ctx.app,
      id,
      50,
    );

    await capture(
      ctx.app,
      reservationId,
      20,
    );

    const again = await capture(
      ctx.app,
      reservationId,
      20,
    );

    expect(again.status).toBe(409);

    expect(problemOf(again)).toMatchObject({
      type: '/problems/invalid-transition',
      code: 'invalid_transition',
      from: 'captured',
      to: 'captured',
      reservation_id: reservationId,
    });
  });

  it('a release after a capture is a 409 invalid_transition', async () => {
    const id = await fundedAccount(
      ctx.app,
      100,
    );

    const reservationId = await reservationOn(
      ctx.app,
      id,
      50,
    );

    await capture(
      ctx.app,
      reservationId,
      50,
    );

    const again = await release(
      ctx.app,
      reservationId,
    );

    expect(again.status).toBe(409);

    expect(problemOf(again)).toMatchObject({
      code: 'invalid_transition',
      from: 'captured',
      to: 'released',
    });

    expect((await get(
      ctx.app,
      `/v1/reservations/${reservationId}`,
    )).body).toMatchObject({ status: 'captured' });
  });

  it('a capture over the reservation is a 422 and leaves everything as it was', async () => {
    const id = await fundedAccount(
      ctx.app,
      100,
    );

    const reservationId = await reservationOn(
      ctx.app,
      id,
      50,
    );

    const refused = await capture(
      ctx.app,
      reservationId,
      51,
    );

    expect(refused.status).toBe(422);

    expect(problemOf(refused)).toMatchObject({
      code: 'capture_exceeds_reservation',
      requested: 51,
      reserved: 50,
    });

    expect(await ctx.service.getAccount(id)).toEqual({
      id,
      balance: 100,
      held: 50,
      available: 50,
    });
  });

  it('a reservation over the available balance is a 402 insufficient_funds', async () => {
    const id = await fundedAccount(
      ctx.app,
      100,
    );

    await reservationOn(
      ctx.app,
      id,
      70,
    );

    const refused = await post(
      ctx.app,
      '/v1/reservations',
      {
        account_id: id,
        amount: 31,
      },
    );

    expect(refused.status).toBe(402);
    expect(refused.headers['content-type']).toMatch(/^application\/problem\+json/);

    expect(problemOf(refused)).toEqual({
      type: '/problems/insufficient-funds',
      title: 'Insufficient funds',
      status: 402,
      detail: `account ${id} has 30 available, 31 requested`,
      code: 'insufficient_funds',
      request_id: refused.headers['x-request-id'],
      account_id: id,
      requested: 31,
      available: 30,
    });
  });

  it('answers 404 for unknown accounts and reservations', async () => {
    const missingAccount = newAccountId();

    const account = await get(
      ctx.app,
      `/v1/accounts/${missingAccount}`,
    );

    expect(account.status).toBe(404);
    expect(problemOf(account).code).toBe('account_not_found');

    const reserve = await post(
      ctx.app,
      '/v1/reservations',
      {
        account_id: missingAccount,
        amount: 1,
      },
    );

    expect(reserve.status).toBe(404);
    expect(problemOf(reserve).code).toBe('account_not_found');

    const missingReservation = randomUUID();

    for (const response of [
      await get(
        ctx.app,
        `/v1/reservations/${missingReservation}`,
      ),
      await capture(
        ctx.app,
        missingReservation,
        1,
      ),
      await release(
        ctx.app,
        missingReservation,
      ),
    ]) {
      expect(response.status).toBe(404);
      expect(problemOf(response).code).toBe('reservation_not_found');
    }
  });
});

describe('the routes before /v1', () => {
  it.each([
    [
      'POST',
      '/accounts/acct-1/credits',
    ],
    [
      'GET',
      '/accounts/acct-1',
    ],
    [
      'POST',
      '/reservations',
    ],
    [
      'POST',
      `/reservations/${randomUUID()}/capture`,
    ],
    [
      'POST',
      `/reservations/${randomUUID()}/release`,
    ],
  ])('%s %s answers 404', async (
    method,
    url,
  ) => {
    const response = await ctx.app.inject({
      method: method as 'GET' | 'POST',
      url,
    });

    expect(response.statusCode).toBe(404);

    expect(response.json()).toMatchObject({
      type: '/problems/route-not-found',
      code: 'route_not_found',
    });
  });

  it('a capture verb under /v1 does not exist either', async () => {
    const response = await post(
      ctx.app,
      `/v1/reservations/${randomUUID()}/capture`,
      { amount: 1 },
    );

    expect(response.status).toBe(404);
  });
});
