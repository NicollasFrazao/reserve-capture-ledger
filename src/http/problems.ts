import type { z } from 'zod';
import type { ErrorBody } from '../domain/errors.js';

/** HTTP status codes the API answers with. */
export const HttpStatus = {
  ok: 200,
  created: 201,
  notModified: 304,
  badRequest: 400,
  paymentRequired: 402,
  notFound: 404,
  methodNotAllowed: 405,
  notAcceptable: 406,
  conflict: 409,
  payloadTooLarge: 413,
  unsupportedMediaType: 415,
  unprocessable: 422,
  internalError: 500,
  serviceUnavailable: 503,
} as const;

/** The media type of every error response (RFC 9457). */
export const PROBLEM_MEDIA_TYPE = 'application/problem+json';

/** One kind of problem: its status, its title and the `detail` its examples show. */
export interface ProblemKind {
  status: number;
  title: string;
  /** An example `detail`, used in the OpenAPI document. */
  example: string;
}

/**
 * Every problem `code` the API can answer with.
 *
 * @remarks
 * The single place a code gets its status: a `LedgerError` subclass with a
 * code missing here is answered as a 500. The README's error table lists the
 * same rows.
 */
export const PROBLEMS = {
  malformed_request: {
    status: HttpStatus.badRequest,
    title: 'Malformed request',
    example: 'Unexpected end of JSON input',
  },
  idempotency_key_required: {
    status: HttpStatus.badRequest,
    title: 'Idempotency-Key required',
    example: 'this operation moves money and requires an Idempotency-Key header',
  },
  insufficient_funds: {
    status: HttpStatus.paymentRequired,
    title: 'Insufficient funds',
    example: 'account acct-42 has 30 available, 31 requested',
  },
  route_not_found: {
    status: HttpStatus.notFound,
    title: 'Route not found',
    example: 'no route matches POST /reservations',
  },
  account_not_found: {
    status: HttpStatus.notFound,
    title: 'Account not found',
    example: 'account acct-42 does not exist',
  },
  reservation_not_found: {
    status: HttpStatus.notFound,
    title: 'Reservation not found',
    example: 'reservation ccaeadfb-8339-4644-ad09-5269cc2ff6a0 does not exist',
  },
  method_not_allowed: {
    status: HttpStatus.methodNotAllowed,
    title: 'Method not allowed',
    example: 'PUT is not supported on /v1/reservations/ccaeadfb-8339-4644-ad09-5269cc2ff6a0; it supports GET, HEAD, PATCH',
  },
  not_acceptable: {
    status: HttpStatus.notAcceptable,
    title: 'Not acceptable',
    example: 'this API answers application/json only',
  },
  invalid_transition: {
    status: HttpStatus.conflict,
    title: 'Invalid transition',
    example: 'reservation ccaeadfb-8339-4644-ad09-5269cc2ff6a0 cannot go from captured to released',
  },
  reservation_expired: {
    status: HttpStatus.conflict,
    title: 'Reservation expired',
    example: 'reservation ccaeadfb-8339-4644-ad09-5269cc2ff6a0 expired at 2026-12-06T10:15:00.000Z',
  },
  request_in_flight: {
    status: HttpStatus.conflict,
    title: 'Request in flight',
    example: 'a request with idempotency key 7d1f0c2e-topup-0001 is still in flight',
  },
  payload_too_large: {
    status: HttpStatus.payloadTooLarge,
    title: 'Payload too large',
    example: 'the request body is larger than 1048576 bytes',
  },
  unsupported_media_type: {
    status: HttpStatus.unsupportedMediaType,
    title: 'Unsupported media type',
    example: 'this route accepts application/json only',
  },
  validation_failed: {
    status: HttpStatus.unprocessable,
    title: 'Validation failed',
    example: 'the request has 1 invalid field',
  },
  invalid_amount: {
    status: HttpStatus.unprocessable,
    title: 'Invalid amount',
    example: 'invalid amount 0: must be positive',
  },
  invalid_ttl: {
    status: HttpStatus.unprocessable,
    title: 'Invalid time to live',
    example: 'the time to live must be a whole number of seconds between 1 and 86400, got 86401',
  },
  capture_exceeds_reservation: {
    status: HttpStatus.unprocessable,
    title: 'Capture exceeds reservation',
    example: 'cannot capture 51 from reservation ccaeadfb-8339-4644-ad09-5269cc2ff6a0 of 50',
  },
  idempotency_key_reused: {
    status: HttpStatus.unprocessable,
    title: 'Idempotency-Key reused',
    example: 'idempotency key 7d1f0c2e-topup-0001 was already used for a different request',
  },
  internal_error: {
    status: HttpStatus.internalError,
    title: 'Internal error',
    example: 'internal error',
  },
  service_unavailable: {
    status: HttpStatus.serviceUnavailable,
    title: 'Service unavailable',
    example: 'the database does not answer',
  },
} as const satisfies Record<string, ProblemKind>;

/** A problem code of {@link PROBLEMS}. */
export type ProblemCode = keyof typeof PROBLEMS;

/** One invalid field: a JSON Pointer into the body, or the name of a parameter or header. */
export type InvalidField = {
  pointer: string;
  detail: string;
} | {
  parameter: string;
  detail: string;
};

/** A problem details document (RFC 9457), with the members this API adds. */
export interface Problem {
  type: string;
  title: string;
  status: number;
  detail: string;
  code: string;
  request_id: string;
  errors?: InvalidField[];
  [extension: string]: unknown;
}

/** Tells whether `code` is one of {@link PROBLEMS}. */
function isProblemCode(code: string): code is ProblemCode {
  return Object.hasOwn(
    PROBLEMS,
    code,
  );
}

/** Returns the `type` URI of a problem code: `/problems/<code in kebab-case>`. */
export function problemType(code: string): string {
  return `/problems/${code.replaceAll(
    '_',
    '-',
  )}`;
}

/** Returns the status a problem code is answered with; a 500 for a code the catalog does not know. */
export function statusOf(code: string): number {
  return isProblemCode(code) ? PROBLEMS[code].status : HttpStatus.internalError;
}

function snakeCase(name: string): string {
  return name.replaceAll(
    /[A-Z]/g,
    (letter) => `_${letter.toLowerCase()}`,
  );
}

/**
 * Builds the problem document of an error body.
 *
 * @remarks
 * The error's structured details become extension members in snake_case
 * (`accountId` is `account_id`), so a client reads `available` without
 * parsing `detail`. An unknown code is answered as an internal error and says
 * nothing about itself.
 */
export function toProblem(
  error: ErrorBody,
  requestId: string,
  errors?: InvalidField[],
): Problem {
  if (!isProblemCode(error.code)) {
    return toProblem(
      {
        code: 'internal_error',
        message: PROBLEMS.internal_error.example,
        details: {},
      },
      requestId,
    );
  }

  const extensions = Object.fromEntries(Object.entries(error.details).map(([
    name,
    value,
  ]) => [
    snakeCase(name),
    value,
  ]));

  return {
    ...extensions,
    type: problemType(error.code),
    title: PROBLEMS[error.code].title,
    status: PROBLEMS[error.code].status,
    detail: error.message,
    code: error.code,
    request_id: requestId,
    ...(errors === undefined ? {} : { errors }),
  };
}

/** Where a schema was applied: the body, or the named parameters of the path or headers. */
export type InputLocation = 'body' | 'parameter';

function pointerOf(path: readonly PropertyKey[]): string {
  return path
    .map((segment) => `/${String(segment).replaceAll(
      '~',
      '~0',
    ).replaceAll(
      '/',
      '~1',
    )}`)
    .join('');
}

/**
 * Lists the invalid fields of a zod failure, one entry per field.
 *
 * @remarks
 * Body fields are addressed with a JSON Pointer (RFC 6901); path parameters
 * and headers by name. An unknown property gets its own pointer, so a typo is
 * reported where it is.
 */
export function invalidFields(
  error: z.ZodError,
  location: InputLocation,
): InvalidField[] {
  return error.issues.flatMap((issue) => {
    const paths = issue.code === 'unrecognized_keys'
      ? issue.keys.map((key) => [
          ...issue.path,
          key,
        ])
      : [issue.path];

    const detail = issue.code === 'unrecognized_keys' ? 'unknown property' : issue.message;

    return paths.map((path): InvalidField => location === 'body'
      ? {
          pointer: pointerOf(path),
          detail,
        }
      : {
          parameter: String(path[0] ?? 'request'),
          detail,
        });
  });
}
