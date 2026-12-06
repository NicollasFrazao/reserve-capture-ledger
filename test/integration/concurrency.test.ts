import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { expectContractKept } from './contract.js';
import {
  capture,
  countRows,
  createTestContext,
  expectLedgerConsistent,
  fundedAccount,
  post,
  problemOf,
  release,
} from './helpers.js';

const ctx = createTestContext();

afterEach(async () => {
  await expectLedgerConsistent(ctx.pool);
  expectContractKept();
});

afterAll(async () => {
  await ctx.close();
});

describe('concurrent writes to one account', () => {
  it('50 parallel reserves on an account that affords 23: exactly 23 succeed, no overdraft', async () => {
    const id = await fundedAccount(
      ctx.app,
      230,
    );

    const responses = await Promise.all(
      Array.from(
        { length: 50 },
        () => post(
          ctx.app,
          '/v1/reservations',
          {
            account_id: id,
            amount: 10,
          },
        ),
      ),
    );

    const statuses = responses.map((response) => response.status);
    expect(statuses.filter((status) => status === 201)).toHaveLength(23);
    expect(statuses.filter((status) => status === 402)).toHaveLength(27);

    expect(await ctx.service.getAccount(id)).toEqual({
      id,
      balance: 230,
      held: 230,
      available: 0,
    });

    expect(await countRows(
      ctx.pool,
      'SELECT 1 FROM reservations WHERE account_id = $1',
      [id],
    )).toBe(23);
  });

  it('uneven amounts racing for the same balance never hold more than it', async () => {
    const id = await fundedAccount(
      ctx.app,
      1000,
    );

    const amounts = Array.from(
      { length: 40 },
      (
        _unused,
        index,
      ) => 10 + ((index * 37) % 90),
    );

    const responses = await Promise.all(
      amounts.map((amount) => post(
        ctx.app,
        '/v1/reservations',
        {
          account_id: id,
          amount,
        },
      )),
    );

    const heldBySuccesses = responses
      .filter((response) => response.status === 201)
      .reduce(
        (
          sum,
          response,
        ) => sum + (response.body.amount as number),
        0,
      );

    const account = await ctx.service.getAccount(id);
    expect(account.held).toBe(heldBySuccesses);
    expect(account.held).toBeLessThanOrEqual(1000);

    // Every refusal was a real one: at the time, the amount did not fit.
    for (const refused of responses.filter((response) => response.status === 402)) {
      const {
        requested,
        available,
      } = problemOf(refused) as unknown as {
        requested: number;
        available: number;
      };

      expect(requested).toBeGreaterThan(available);
    }
  });

  it('a capture and a release racing on one reservation: exactly one wins', async () => {
    const id = await fundedAccount(
      ctx.app,
      100,
    );

    for (let round = 0; round < 10; round += 1) {
      const reserved = await post(
        ctx.app,
        '/v1/reservations',
        {
          account_id: id,
          amount: 10,
        },
      );

      const reservationId = reserved.body.id as string;

      const [
        captured,
        released,
      ] = await Promise.all([
        capture(
          ctx.app,
          reservationId,
          10,
        ),
        release(
          ctx.app,
          reservationId,
        ),
      ]);

      const statuses = [
        captured.status,
        released.status,
      ].sort((
        left,
        right,
      ) => left - right);

      expect(statuses).toEqual([
        200,
        409,
      ]);
    }

    const account = await ctx.service.getAccount(id);
    expect(account.held).toBe(0);
  });

  it('credits, reserves, captures and releases interleaved keep the books straight', async () => {
    const id = await fundedAccount(
      ctx.app,
      500,
    );

    await Promise.all(
      Array.from(
        { length: 30 },
        async (
          _unused,
          index,
        ) => {
          if (index % 3 === 0) {
            await post(
              ctx.app,
              `/v1/accounts/${id}/credits`,
              { amount: 25 },
            );

            return;
          }

          const reserved = await post(
            ctx.app,
            '/v1/reservations',
            {
              account_id: id,
              amount: 40,
            },
          );

          if (reserved.status !== 201) {
            return;
          }

          const reservationId = reserved.body.id as string;

          if (index % 3 === 1) {
            await capture(
              ctx.app,
              reservationId,
              15,
            );
          } else {
            await release(
              ctx.app,
              reservationId,
            );
          }
        },
      ),
    );

    const account = await ctx.service.getAccount(id);
    expect(account.held).toBe(0);
    expect(account.balance).toBeGreaterThanOrEqual(0);
  });
});
