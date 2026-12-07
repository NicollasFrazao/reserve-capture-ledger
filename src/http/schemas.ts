import { z } from 'zod';
import type { AccountView } from '../domain/account.js';
import type { ReservationView } from '../domain/reservation.js';

// The request and response schemas, in the snake_case clients see. The same
// schemas validate requests and generate the OpenAPI document (`openapi.ts`
// names them as its components),
// so the contract and the code cannot drift. The mappers at the end are the
// only place a snake_case name meets a camelCase one.

const EXAMPLE_AMOUNT = 2500;
const EXAMPLE_TTL_SECONDS = 300;

const amount = z
  .number()
  .int()
  .positive()
  .max(Number.MAX_SAFE_INTEGER)
  .meta({
    description: 'Integer minor units of credit; positive',
    examples: [EXAMPLE_AMOUNT],
  });

const accountId = z
  .string()
  .regex(
    /^[\w-]{1,64}$/,
    'letters, digits, "_" or "-", up to 64',
  )
  .meta({
    description: 'The account id the client chose: letters, digits, `_` or `-`, up to 64',
    examples: ['acct-42'],
  });

const reservationId = z.uuid().meta({
  description: 'The reservation id the service generated',
  examples: ['ccaeadfb-8339-4644-ad09-5269cc2ff6a0'],
});

const timestamp = z.iso.datetime().meta({
  description: 'RFC 3339, in UTC',
  examples: ['2026-12-06T10:15:00.000Z'],
});

/** Path parameters of `/v1/accounts/{id}` and its sub-resources. */
export const accountParams = z.object({ id: accountId }).strict();

/** Path parameters of `/v1/reservations/{id}`. */
export const reservationParams = z.object({ id: reservationId }).strict();

/** Body of `POST /v1/accounts/{id}/credits`: the amount to add to the account. */
export const creditRequest = z
  .object({ amount })
  .strict()
  .meta({
    description: 'A top-up of the account',
  });

/** Body of `POST /v1/reservations`: the account, the amount to hold and its lifetime. */
export const reserveRequest = z
  .object({
    account_id: accountId,
    amount,
    ttl_seconds: z
      .number()
      .int()
      .positive()
      .optional()
      .meta({
        description: 'Seconds until the hold expires; 900 when omitted, at most 86400',
        examples: [EXAMPLE_TTL_SECONDS],
      }),
  })
  .strict()
  .meta({
    description: 'A hold on part of the available balance',
  });

/** Body of `PATCH /v1/reservations/{id}` (JSON Merge Patch): a capture or a release. */
export const reservationPatch = z
  .discriminatedUnion(
    'status',
    [
      z
        .object({
          status: z.literal('captured'),
          captured_amount: amount,
        })
        .strict()
        .meta({
          title: 'Capture',
          description: 'Charges `captured_amount`, at most the reserved amount, and releases the rest',
        }),
      z
        .object({ status: z.literal('released') })
        .strict()
        .meta({
          title: 'Release',
          description: 'Cancels the hold; nothing is charged',
        }),
    ],
  )
  .meta({
    description: 'The transition out of `reserved`: a capture or a release',
  });

/** The headers of a write: the Idempotency-Key, required. */
export const idempotencyKeyHeader = z
  .string()
  .regex(
    /^[\x21-\x7E]{1,255}$/,
    'Idempotency-Key must be 1 to 255 visible ASCII characters',
  )
  .meta({
    description: 'Makes a retried write safe: the same key and body replay the first response',
    examples: ['7d1f0c2e-topup-0001'],
  });

/** An account as clients see it. */
export const accountResource = z
  .object({
    id: accountId,
    balance: z.number().int().nonnegative().meta({ description: 'Everything the account owns, held or not' }),
    held: z.number().int().nonnegative().meta({ description: 'The sum of the active holds' }),
    available: z.number().int().nonnegative().meta({ description: '`balance - held`' }),
  })
  .strict()
  .meta({
    description: 'An account balance, in integer minor units of credit',
  });

/** A reservation as clients see it. */
export const reservationResource = z
  .object({
    id: reservationId,
    account_id: accountId,
    amount,
    status: z.enum([
      'reserved',
      'captured',
      'released',
      'expired',
    ]).meta({ description: 'Only `reserved` is not final. Clients must accept values they do not know yet' }),
    captured_amount: z.number().int().positive().nullable().meta({ description: 'The amount charged, once captured' }),
    released_amount: z.number().int().nonnegative().nullable().meta({ description: 'The part of the hold given back, once final' }),
    expires_at: timestamp,
    created_at: timestamp,
    finalized_at: timestamp.nullable(),
  })
  .strict()
  .meta({
    description: 'A hold on part of an account balance, with a lifetime',
  });

/** The body of `GET /health/live` and `GET /health/ready`. */
export const healthResource = z
  .object({ status: z.literal('ok') })
  .strict()
  .meta({
    description: 'The process answers (live), and its database too (ready)',
  });

const invalidField = z.union([
  z
    .object({
      pointer: z.string().meta({ description: 'A JSON Pointer (RFC 6901) into the request body' }),
      detail: z.string(),
    })
    .strict(),
  z
    .object({
      parameter: z.string().meta({ description: 'A path parameter or a header' }),
      detail: z.string(),
    })
    .strict(),
]);

/** A problem details document (RFC 9457), with the extension members this API sends. */
export const problemResource = z
  .object({
    type: z.string().meta({ description: 'A stable URI per kind of problem, relative to the base URL' }),
    title: z.string(),
    status: z.number().int(),
    detail: z.string(),
    code: z.string().meta({ description: 'The `type` in snake_case, for clients that switch on it' }),
    request_id: z.string().meta({ description: 'The `X-Request-Id` of the response' }),
    errors: z.array(invalidField).optional().meta({ description: 'Every invalid field of a validation failure' }),
    account_id: z.string().optional(),
    reservation_id: z.string().optional(),
    requested: z.number().optional(),
    available: z.number().optional(),
    reserved: z.number().optional(),
    from: z.string().optional(),
    to: z.string().optional(),
    expires_at: z.string().optional(),
    value: z.number().optional(),
    key: z.string().optional(),
    ttl_seconds: z.number().optional(),
    max: z.number().optional(),
  })
  .strict()
  .meta({
    description: 'An error. The members after `errors` are the structured details of some codes',
  });

/** The account body clients receive. */
export type AccountResource = z.infer<typeof accountResource>;

/** The reservation body clients receive. */
export type ReservationResource = z.infer<typeof reservationResource>;

/** Maps an account view to its snake_case resource. */
export function toAccountResource(account: AccountView): AccountResource {
  return {
    id: account.id,
    balance: account.balance,
    held: account.held,
    available: account.available,
  };
}

/** Maps a reservation view to its snake_case resource. */
export function toReservationResource(reservation: ReservationView): ReservationResource {
  return {
    id: reservation.id,
    account_id: reservation.accountId,
    amount: reservation.amount,
    status: reservation.status,
    captured_amount: reservation.capturedAmount,
    released_amount: reservation.releasedAmount,
    expires_at: reservation.expiresAt,
    created_at: reservation.createdAt,
    finalized_at: reservation.finalizedAt,
  };
}
