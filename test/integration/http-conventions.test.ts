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
  patch,
  post,
  problemOf,
  reservationOn,
} from './helpers.js';

const ctx = createTestContext();

// A service whose database never answers: every transaction fails to open.
const down = createTestContext(() => ({
  transaction: () => Promise.reject(new Error('connection refused')),
}));

afterEach(async () => {
  await expectLedgerConsistent(ctx.pool);
  expectContractKept();
});

afterAll(async () => {
  await Promise.all([
    ctx.close(),
    down.close(),
  ]);
});

describe('validation is a 422 with a JSON Pointer per invalid field', () => {
  it.each([
    [
      'a fraction',
      { amount: 10.5 },
      '/amount',
    ],
    [
      'zero',
      { amount: 0 },
      '/amount',
    ],
    [
      'a negative amount',
      { amount: -5 },
      '/amount',
    ],
    [
      'a string',
      { amount: '10' },
      '/amount',
    ],
    [
      'an unknown property',
      {
        amount: 10,
        currency: 'XYZ',
      },
      '/currency',
    ],
  ])('a credit with %s', async (
    _label,
    body,
    pointer,
  ) => {
    const response = await post(
      ctx.app,
      `/v1/accounts/${newAccountId()}/credits`,
      body,
    );

    expect(response.status).toBe(422);

    expect(problemOf(response)).toMatchObject({
      type: '/problems/validation-failed',
      code: 'validation_failed',
      status: 422,
      errors: [{ pointer }],
    });
  });

  it('every invalid field of a reservation is listed, in snake_case', async () => {
    const response = await post(
      ctx.app,
      '/v1/reservations',
      {
        accountId: 'acct-1',
        amount: 0,
        ttl_seconds: 'soon',
      },
    );

    expect(response.status).toBe(422);

    const pointers = problemOf(response).errors?.map((error) => error.pointer).sort();

    expect(pointers).toEqual([
      '/accountId',
      '/account_id',
      '/amount',
      '/ttl_seconds',
    ]);
  });

  it('a time to live over the maximum is a 422 invalid_ttl', async () => {
    const id = await fundedAccount(
      ctx.app,
      10,
    );

    const response = await post(
      ctx.app,
      '/v1/reservations',
      {
        account_id: id,
        amount: 1,
        ttl_seconds: 86_401,
      },
    );

    expect(response.status).toBe(422);

    expect(problemOf(response)).toMatchObject({
      code: 'invalid_ttl',
      ttl_seconds: 86_401,
      max: 86_400,
    });
  });

  it('a malformed path parameter names the parameter', async () => {
    const credit = await post(
      ctx.app,
      '/v1/accounts/has%20spaces/credits',
      { amount: 1 },
    );

    expect(credit.status).toBe(422);
    expect(problemOf(credit).errors).toEqual([expect.objectContaining({ parameter: 'id' })]);

    const read = await get(
      ctx.app,
      '/v1/reservations/not-a-uuid',
    );

    expect(read.status).toBe(422);
    expect(problemOf(read).errors).toEqual([expect.objectContaining({ parameter: 'id' })]);
  });

  describe('PATCH /v1/reservations/{id}', () => {
    it.each([
      [
        'captured without captured_amount',
        { status: 'captured' },
        '/captured_amount',
      ],
      [
        'released with captured_amount',
        {
          status: 'released',
          captured_amount: 5,
        },
        '/captured_amount',
      ],
      [
        'another status',
        { status: 'expired' },
        '/status',
      ],
      [
        'no status',
        { captured_amount: 5 },
        '/status',
      ],
      [
        'an unknown property',
        {
          status: 'released',
          reason: 'changed my mind',
        },
        '/reason',
      ],
      [
        'a captured_amount of zero',
        {
          status: 'captured',
          captured_amount: 0,
        },
        '/captured_amount',
      ],
    ])('refuses %s with a 422 and changes nothing', async (
      _label,
      body,
      pointer,
    ) => {
      const id = await fundedAccount(
        ctx.app,
        100,
      );

      const reservationId = await reservationOn(
        ctx.app,
        id,
        50,
      );

      const response = await patch(
        ctx.app,
        `/v1/reservations/${reservationId}`,
        body,
      );

      expect(response.status).toBe(422);
      expect(problemOf(response).code).toBe('validation_failed');
      expect(problemOf(response).errors?.map((error) => error.pointer)).toContain(pointer);

      expect((await get(
        ctx.app,
        `/v1/reservations/${reservationId}`,
      )).body).toMatchObject({ status: 'reserved' });
    });
  });
});

describe('unreadable requests are a 400', () => {
  it('malformed JSON', async () => {
    const response = await ctx.app.inject({
      method: 'POST',
      url: `/v1/accounts/${newAccountId()}/credits`,
      headers: {
        'idempotency-key': 'k',
        'content-type': 'application/json',
      },
      payload: '{"amount":',
    });

    expect(response.statusCode).toBe(400);
    expect(response.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(response.json()).toMatchObject({ code: 'malformed_request' });
  });

  it('a missing Idempotency-Key, on every write', async () => {
    const id = await fundedAccount(
      ctx.app,
      100,
    );

    const reservationId = await reservationOn(
      ctx.app,
      id,
      10,
    );

    for (const response of [
      await post(
        ctx.app,
        `/v1/accounts/${id}/credits`,
        { amount: 10 },
        null,
      ),
      await post(
        ctx.app,
        '/v1/reservations',
        {
          account_id: id,
          amount: 1,
        },
        null,
      ),
      await capture(
        ctx.app,
        reservationId,
        1,
        null,
      ),
    ]) {
      expect(response.status).toBe(400);
      expect(problemOf(response).code).toBe('idempotency_key_required');
    }
  });

  it('a malformed Idempotency-Key names the header', async () => {
    const response = await post(
      ctx.app,
      `/v1/accounts/${newAccountId()}/credits`,
      { amount: 10 },
      'x'.repeat(256),
    );

    expect(response.status).toBe(400);

    expect(problemOf(response)).toMatchObject({
      code: 'malformed_request',
      errors: [{ parameter: 'Idempotency-Key' }],
    });
  });
});

describe('content negotiation', () => {
  it('a POST with another Content-Type is a 415', async () => {
    for (const contentType of [
      'text/plain',
      'application/merge-patch+json',
    ]) {
      const response = await ctx.app.inject({
        method: 'POST',
        url: `/v1/accounts/${newAccountId()}/credits`,
        headers: {
          'idempotency-key': randomUUID(),
          'content-type': contentType,
        },
        payload: '{"amount":1}',
      });

      expect(response.statusCode).toBe(415);
      expect(response.json()).toMatchObject({ code: 'unsupported_media_type' });
    }
  });

  it('a PATCH must be a JSON Merge Patch', async () => {
    const id = await fundedAccount(
      ctx.app,
      100,
    );

    const reservationId = await reservationOn(
      ctx.app,
      id,
      10,
    );

    const response = await ctx.app.inject({
      method: 'PATCH',
      url: `/v1/reservations/${reservationId}`,
      headers: {
        'idempotency-key': randomUUID(),
        'content-type': 'application/json',
      },
      payload: '{"status":"released"}',
    });

    expect(response.statusCode).toBe(415);
  });

  it('a body over the limit is a 413', async () => {
    const response = await post(
      ctx.app,
      `/v1/accounts/${newAccountId()}/credits`,
      {
        amount: 1,
        padding: 'x'.repeat(1_100_000),
      },
    );

    expect(response.status).toBe(413);
    expect(problemOf(response).code).toBe('payload_too_large');
  });

  it('an Accept without JSON is a 406; JSON, a wildcard or a list including either is served', async () => {
    const id = await fundedAccount(
      ctx.app,
      100,
    );

    const refused = await get(
      ctx.app,
      `/v1/accounts/${id}`,
      { accept: 'text/csv' },
    );

    expect(refused.status).toBe(406);
    expect(problemOf(refused).code).toBe('not_acceptable');

    expect((await get(
      ctx.app,
      `/v1/accounts/${id}`,
      { accept: 'application/json;q=0, text/html' },
    )).status).toBe(406);

    for (const accept of [
      'application/json',
      'text/html, */*;q=0.1',
      'application/*',
      'application/problem+json',
    ]) {
      expect((await get(
        ctx.app,
        `/v1/accounts/${id}`,
        { accept },
      )).status).toBe(200);
    }
  });
});

describe('conditional reads', () => {
  it('GET /v1/accounts/{id} answers 304 to its own ETag, and 200 once the account changed', async () => {
    const id = await fundedAccount(
      ctx.app,
      100,
    );

    const first = await get(
      ctx.app,
      `/v1/accounts/${id}`,
    );

    const etag = String(first.headers.etag);

    const unchanged = await get(
      ctx.app,
      `/v1/accounts/${id}`,
      { 'if-none-match': etag },
    );

    expect(unchanged.status).toBe(304);
    expect(unchanged.raw).toBe('');
    expect(unchanged.headers.etag).toBe(etag);

    expect((await get(
      ctx.app,
      `/v1/accounts/${id}`,
      { 'if-none-match': `"other", W/${etag}` },
    )).status).toBe(304);

    await reservationOn(
      ctx.app,
      id,
      10,
    );

    const changed = await get(
      ctx.app,
      `/v1/accounts/${id}`,
      { 'if-none-match': etag },
    );

    expect(changed.status).toBe(200);
    expect(changed.headers.etag).not.toBe(etag);
  });

  it('GET /v1/reservations/{id} answers 304 to its own ETag, and 200 once it was captured', async () => {
    const id = await fundedAccount(
      ctx.app,
      100,
    );

    const reservationId = await reservationOn(
      ctx.app,
      id,
      10,
    );

    const url = `/v1/reservations/${reservationId}`;

    const first = await get(
      ctx.app,
      url,
    );

    const etag = String(first.headers.etag);

    expect((await get(
      ctx.app,
      url,
      { 'if-none-match': etag },
    )).status).toBe(304);

    expect((await get(
      ctx.app,
      url,
      { 'if-none-match': '*' },
    )).status).toBe(304);

    await capture(
      ctx.app,
      reservationId,
      5,
    );

    expect((await get(
      ctx.app,
      url,
      { 'if-none-match': etag },
    )).status).toBe(200);
  });
});

describe('tracing', () => {
  it('every response carries an X-Request-Id, the caller\'s when it is valid', async () => {
    const generated = await get(
      ctx.app,
      '/health/live',
    );

    expect(generated.headers['x-request-id']).toMatch(/^[\da-f-]{36}$/);

    const echoed = await get(
      ctx.app,
      `/v1/accounts/${newAccountId()}`,
      { 'x-request-id': 'trace-42.a:b' },
    );

    expect(echoed.headers['x-request-id']).toBe('trace-42.a:b');
    expect(problemOf(echoed).request_id).toBe('trace-42.a:b');

    const replaced = await get(
      ctx.app,
      '/health/live',
      { 'x-request-id': 'not valid\u0000' },
    );

    expect(replaced.headers['x-request-id']).not.toBe('not valid\u0000');
  });

  it('an unknown route is a problem too', async () => {
    const response = await get(
      ctx.app,
      '/v2/accounts?x=1',
    );

    expect(response.status).toBe(404);

    expect(problemOf(response)).toMatchObject({
      code: 'route_not_found',
      detail: 'no route matches GET /v2/accounts',
    });

    expect(response.headers['x-request-id']).toEqual(expect.any(String));
  });
});

describe('a known path called with a method it does not support', () => {
  it('PUT /v1/reservations/{id} is a 405 with Allow and a problem body', async () => {
    const id = randomUUID();

    const response = await ctx.app.inject({
      method: 'PUT',
      url: `/v1/reservations/${id}?x=1`,
      headers: { 'content-type': 'application/json' },
      payload: '{"status":"released"}',
    });

    expect(response.statusCode).toBe(405);
    expect(response.headers.allow).toBe('GET, HEAD, PATCH');
    expect(response.headers['content-type']).toMatch(/^application\/problem\+json/);

    expect(response.json()).toEqual({
      type: '/problems/method-not-allowed',
      title: 'Method not allowed',
      status: 405,
      detail: `PUT is not supported on /v1/reservations/${id}; it supports GET, HEAD, PATCH`,
      code: 'method_not_allowed',
      request_id: response.headers['x-request-id'],
    });
  });

  it.each([
    [
      'DELETE',
      '/v1/accounts/acct-1',
      'GET, HEAD',
    ],
    [
      'POST',
      `/v1/reservations/${randomUUID()}`,
      'GET, HEAD, PATCH',
    ],
    [
      'GET',
      '/v1/reservations',
      'POST',
    ],
    [
      'GET',
      '/v1/accounts/acct-1/credits',
      'POST',
    ],
    [
      'DELETE',
      '/health/live',
      'GET, HEAD',
    ],
  ] as const)('%s %s answers Allow: %s', async (
    method,
    url,
    allow,
  ) => {
    const response = await ctx.app.inject({
      method,
      url,
    });

    expect(response.statusCode).toBe(405);
    expect(response.headers.allow).toBe(allow);
    expect(response.json()).toMatchObject({ code: 'method_not_allowed' });
  });

  it('an unknown path is still a 404 route_not_found, without Allow', async () => {
    const response = await ctx.app.inject({
      method: 'PUT',
      url: '/v1/refunds/1',
    });

    expect(response.statusCode).toBe(404);
    expect(response.headers.allow).toBeUndefined();
    expect(response.json()).toMatchObject({ code: 'route_not_found' });
  });
});

describe('operational routes', () => {
  it('GET /health/live answers 200', async () => {
    const response = await get(
      ctx.app,
      '/health/live',
    );

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: 'ok' });
  });

  it('GET /health/ready answers 200 when PostgreSQL answers, 503 with Retry-After otherwise', async () => {
    const ready = await get(
      ctx.app,
      '/health/ready',
    );

    expect(ready.status).toBe(200);

    const unavailable = await get(
      down.app,
      '/health/ready',
    );

    expect(unavailable.status).toBe(503);
    expect(unavailable.headers['retry-after']).toBe('1');
    expect(problemOf(unavailable).code).toBe('service_unavailable');
  });

  it('GET /v1/openapi.json serves the OpenAPI 3.1 document', async () => {
    const response = await get(
      ctx.app,
      '/v1/openapi.json',
    );

    expect(response.status).toBe(200);

    expect(response.headers['content-type']).toMatch(/^application\/json/);
    expect(response.body.openapi).toBe('3.1.0');

    expect(Object.keys(response.body.paths as object)).toEqual([
      '/v1/accounts/{id}/credits',
      '/v1/accounts/{id}',
      '/v1/reservations',
      '/v1/reservations/{id}',
      '/v1/openapi.json',
      '/health/live',
      '/health/ready',
    ]);
  });
});
