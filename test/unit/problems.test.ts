import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { invalidFields, statusOf, toProblem } from '../../src/http/problems.js';

describe('toProblem', () => {
  it('turns an error body into a problem, with its details in snake_case', () => {
    const problem = toProblem(
      {
        code: 'reservation_expired',
        message: 'reservation r-1 expired at 2026-12-06T10:15:00.000Z',
        details: {
          reservationId: 'r-1',
          expiresAt: '2026-12-06T10:15:00.000Z',
        },
      },
      'req-1',
    );

    expect(problem).toEqual({
      type: '/problems/reservation-expired',
      title: 'Reservation expired',
      status: 409,
      detail: 'reservation r-1 expired at 2026-12-06T10:15:00.000Z',
      code: 'reservation_expired',
      request_id: 'req-1',
      reservation_id: 'r-1',
      expires_at: '2026-12-06T10:15:00.000Z',
    });
  });

  it('answers a code the catalog does not know as an internal error that says nothing about it', () => {
    const problem = toProblem(
      {
        code: 'something_new',
        message: 'secret internals',
        details: { table: 'accounts' },
      },
      'req-2',
    );

    expect(problem).toEqual({
      type: '/problems/internal-error',
      title: 'Internal error',
      status: 500,
      detail: 'internal error',
      code: 'internal_error',
      request_id: 'req-2',
    });

    expect(statusOf('something_new')).toBe(500);
  });
});

describe('invalidFields', () => {
  it('escapes "~" and "/" in JSON Pointers (RFC 6901)', () => {
    const parsed = z.object({ 'a/b~c': z.number() }).safeParse({ 'a/b~c': 'x' });

    expect(parsed.success).toBe(false);

    expect(invalidFields(
      parsed.error as z.ZodError,
      'body',
    )).toEqual([
      {
        pointer: '/a~1b~0c',
        detail: expect.any(String) as string,
      },
    ]);
  });
});
