import Fastify, {
  type FastifyError,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
  type HTTPMethods,
} from 'fastify';
import type { z } from 'zod';
import type { Execution } from '../application/idempotency.js';
import type { LedgerService } from '../application/ledger-service.js';
import { type ErrorBody, LedgerError } from '../domain/errors.js';
import {
  acceptsJson,
  entityTag,
  JSON_MEDIA_TYPE,
  matchesNoneMatch,
  mediaTypeOf,
  MERGE_PATCH_MEDIA_TYPE,
  requestIdFrom,
} from './negotiation.js';
import { buildOpenApiDocument } from './openapi.js';
import {
  HttpStatus,
  type InputLocation,
  type InvalidField,
  invalidFields,
  PROBLEM_MEDIA_TYPE,
  type ProblemCode,
  PROBLEMS,
  statusOf,
  toProblem,
} from './problems.js';
import {
  accountParams,
  creditRequest,
  idempotencyKeyHeader,
  reservationParams,
  reservationPatch,
  reserveRequest,
  toAccountResource,
  toReservationResource,
} from './schemas.js';

const RETRY_AFTER_SECONDS = '1';
const CACHE_CONTROL = 'Cache-Control';
const NO_STORE = 'private, no-store';
const REVALIDATE = 'private, no-cache';
const RESERVATIONS_PATH = '/v1/reservations';
const RESERVATION_PATH = '/v1/reservations/:id';
const PARAMETER: InputLocation = 'parameter';
const BODY: InputLocation = 'body';

/** Problem codes a client should retry after a pause; they carry `Retry-After`. */
const RETRYABLE: ReadonlySet<string> = new Set<ProblemCode>([
  'request_in_flight',
  'service_unavailable',
]);

/** A request the HTTP layer refuses before it reaches the service. */
class HttpProblem extends Error {
  /**
   * Builds the problem a route answers with instead of calling the service.
   *
   * @param code - The problem code; its status comes from the catalog.
   * @param detail - What is wrong with this request.
   * @param errors - The invalid fields, for a validation failure.
   */
  constructor(
    readonly code: ProblemCode,
    readonly detail: string,
    readonly errors?: InvalidField[],
  ) {
    super(detail);
  }
}

function sendProblem(
  request: FastifyRequest,
  reply: FastifyReply,
  error: ErrorBody,
  errors?: InvalidField[],
): FastifyReply {
  if (RETRYABLE.has(error.code)) {
    void reply.header(
      'Retry-After',
      RETRY_AFTER_SECONDS,
    );
  }

  return reply
    .code(statusOf(error.code))
    .type(PROBLEM_MEDIA_TYPE)
    .send(toProblem(
      error,
      request.id,
      errors,
    ));
}

function problemBody(
  code: ProblemCode,
  detail: string,
): ErrorBody {
  return {
    code,
    message: detail,
    details: {},
  };
}

/** Builds the problem of an error Fastify raised itself: unreadable JSON, a body too large, an unknown media type. */
function fastifyProblem(error: FastifyError): ErrorBody | undefined {
  if (
    typeof error.statusCode !== 'number'
    || error.statusCode < HttpStatus.badRequest
    || error.statusCode >= HttpStatus.internalError
  ) {
    return undefined;
  }

  const codes: Partial<Record<number, ProblemCode>> = {
    [HttpStatus.payloadTooLarge]: 'payload_too_large',
    [HttpStatus.unsupportedMediaType]: 'unsupported_media_type',
  };

  return problemBody(
    codes[error.statusCode] ?? 'malformed_request',
    error.message,
  );
}

/** Maps every error a route can raise to a problem details response. */
function handleError(
  error: FastifyError,
  request: FastifyRequest,
  reply: FastifyReply,
): FastifyReply {
  if (error instanceof HttpProblem) {
    return sendProblem(
      request,
      reply,
      problemBody(
        error.code,
        error.detail,
      ),
      error.errors,
    );
  }

  const known = error instanceof LedgerError ? error.toJSON() : fastifyProblem(error);

  if (known !== undefined) {
    return sendProblem(
      request,
      reply,
      known,
    );
  }

  request.log.error(error);

  return sendProblem(
    request,
    reply,
    problemBody(
      'internal_error',
      PROBLEMS.internal_error.example,
    ),
  );
}

/**
 * Refuses a body of another media type than the route's.
 *
 * @throws {@link HttpProblem} `unsupported_media_type` when the body has another media type.
 */
function requireMediaType(
  request: FastifyRequest,
  expected: string,
): void {
  const actual = mediaTypeOf(request.headers['content-type']);

  if (
    actual !== undefined
    && actual !== expected
  ) {
    throw new HttpProblem(
      'unsupported_media_type',
      `this route accepts ${expected} only`,
    );
  }
}

/**
 * Reads the Idempotency-Key header.
 *
 * @throws {@link HttpProblem} `idempotency_key_required` when it is missing, `malformed_request` when it is invalid.
 */
function idempotencyKey(request: FastifyRequest): string {
  const header = request.headers['idempotency-key'];

  if (header === undefined) {
    throw new HttpProblem(
      'idempotency_key_required',
      'this operation moves money and requires an Idempotency-Key header',
    );
  }

  const parsed = idempotencyKeyHeader.safeParse(header);

  if (!parsed.success) {
    throw new HttpProblem(
      'malformed_request',
      'the Idempotency-Key header is malformed',
      parsed.error.issues.map((issue) => ({
        parameter: 'Idempotency-Key',
        detail: issue.message,
      })),
    );
  }

  return parsed.data;
}

/** The result of one schema applied to one part of the request. */
type Parsed<T> = {
  ok: true;
  data: T;
} | {
  ok: false;
  errors: InvalidField[];
};

function parse<T>(
  schema: z.ZodType<T>,
  input: unknown,
  location: InputLocation,
): Parsed<T> {
  const parsed = schema.safeParse(input);

  return parsed.success
    ? {
        ok: true,
        data: parsed.data,
      }
    : {
        ok: false,
        errors: invalidFields(
          parsed.error,
          location,
        ),
      };
}

/**
 * Unwraps the parts of a request, or refuses it listing every invalid field of every part.
 *
 * @throws {@link HttpProblem} `validation_failed` when any part is invalid.
 */
function validated<T extends unknown[]>(...results: { [K in keyof T]: Parsed<T[K]> }): T {
  const errors = results.flatMap((result) => result.ok ? [] : result.errors);

  if (errors.length > 0) {
    throw new HttpProblem(
      'validation_failed',
      `the request has ${errors.length} invalid field${errors.length === 1 ? '' : 's'}`,
      errors,
    );
  }

  return results.map((result) => result.ok ? result.data : undefined) as T;
}

/** What a successful write answers. */
interface Success {
  status: number;
  body: unknown;
  location?: string;
}

/** Writes an execution, so that the same outcome always produces the same response. */
function sendExecution<T>(
  request: FastifyRequest,
  reply: FastifyReply,
  execution: Execution<T>,
  success: (value: T) => Success,
): FastifyReply {
  if (execution.replayed) {
    void reply.header(
      'Idempotent-Replayed',
      'true',
    );
  }

  const { outcome } = execution;

  if (!outcome.ok) {
    return sendProblem(
      request,
      reply,
      outcome.error,
    );
  }

  const answer = success(outcome.value);

  if (answer.location !== undefined) {
    void reply.header(
      'Location',
      answer.location,
    );
  }

  return reply.code(answer.status).send(answer.body);
}

/** Answers a read with its `ETag`, or a 304 when the caller already holds that version. */
function sendCacheable(
  request: FastifyRequest,
  reply: FastifyReply,
  body: unknown,
): FastifyReply {
  const serialized = JSON.stringify(body);
  const tag = entityTag(serialized);

  void reply
    .header(
      'ETag',
      tag,
    )
    .header(
      CACHE_CONTROL,
      REVALIDATE,
    );

  if (matchesNoneMatch(
    request.headers['if-none-match'],
    tag,
  )) {
    return reply.code(HttpStatus.notModified).send();
  }

  return reply
    .code(HttpStatus.ok)
    .type(JSON_MEDIA_TYPE)
    .send(serialized);
}

function routeAccounts(
  app: FastifyInstance,
  service: LedgerService,
): void {
  app.post(
    '/v1/accounts/:id/credits',
    async (
      request,
      reply,
    ) => {
      requireMediaType(
        request,
        JSON_MEDIA_TYPE,
      );

      const key = idempotencyKey(request);

      const [
        { id },
        body,
      ] = validated(
        parse(
          accountParams,
          request.params,
          PARAMETER,
        ),
        parse(
          creditRequest,
          request.body,
          BODY,
        ),
      );

      const execution = await service.credit({
        accountId: id,
        amount: body.amount,
        idempotencyKey: key,
      });

      return sendExecution(
        request,
        reply,
        execution,
        (value) => ({
          status: HttpStatus.created,
          body: toAccountResource(value.account),
        }),
      );
    },
  );

  app.get(
    '/v1/accounts/:id',
    async (
      request,
      reply,
    ) => {
      const [{ id }] = validated(parse(
        accountParams,
        request.params,
        PARAMETER,
      ));

      return sendCacheable(
        request,
        reply,
        toAccountResource(await service.getAccount(id)),
      );
    },
  );
}

function routeReservations(
  app: FastifyInstance,
  service: LedgerService,
): void {
  app.post(
    RESERVATIONS_PATH,
    async (
      request,
      reply,
    ) => {
      requireMediaType(
        request,
        JSON_MEDIA_TYPE,
      );

      const key = idempotencyKey(request);

      const [body] = validated(parse(
        reserveRequest,
        request.body,
        BODY,
      ));

      const execution = await service.reserve({
        accountId: body.account_id,
        amount: body.amount,
        ttlSeconds: body.ttl_seconds,
        idempotencyKey: key,
      });

      return sendExecution(
        request,
        reply,
        execution,
        (value) => ({
          status: HttpStatus.created,
          body: toReservationResource(value.reservation),
          location: `${RESERVATIONS_PATH}/${value.reservation.id}`,
        }),
      );
    },
  );

  app.get(
    RESERVATION_PATH,
    async (
      request,
      reply,
    ) => {
      const [{ id }] = validated(parse(
        reservationParams,
        request.params,
        PARAMETER,
      ));

      return sendCacheable(
        request,
        reply,
        toReservationResource(await service.getReservation(id)),
      );
    },
  );

  app.patch(
    RESERVATION_PATH,
    async (
      request,
      reply,
    ) => {
      requireMediaType(
        request,
        MERGE_PATCH_MEDIA_TYPE,
      );

      const key = idempotencyKey(request);

      const [
        { id },
        patch,
      ] = validated(
        parse(
          reservationParams,
          request.params,
          PARAMETER,
        ),
        parse(
          reservationPatch,
          request.body,
          BODY,
        ),
      );

      const execution = patch.status === 'captured'
        ? await service.capture({
            reservationId: id,
            amount: patch.captured_amount,
            idempotencyKey: key,
          })
        : await service.release({
            reservationId: id,
            idempotencyKey: key,
          });

      return sendExecution(
        request,
        reply,
        execution,
        (value) => ({
          status: HttpStatus.ok,
          body: toReservationResource(value.reservation),
        }),
      );
    },
  );
}

function routeOperational(
  app: FastifyInstance,
  service: LedgerService,
): void {
  const document = JSON.stringify(buildOpenApiDocument());

  app.get(
    '/v1/openapi.json',
    (
      _request,
      reply,
    ) => reply.type(JSON_MEDIA_TYPE).send(document),
  );

  app.get(
    '/health/live',
    () => ({ status: 'ok' }),
  );

  app.get(
    '/health/ready',
    async (request) => {
      try {
        await service.checkDatabase();
      } catch (error) {
        request.log.warn(
          { error },
          'readiness check failed',
        );

        throw new HttpProblem(
          'service_unavailable',
          PROBLEMS.service_unavailable.example,
        );
      }

      return { status: 'ok' };
    },
  );
}

/**
 * Lists the methods a concrete path is served with, sorted; empty when no route matches the path.
 *
 * @param app - The instance whose router is asked.
 * @param methods - Every method a route was registered with, so a new route needs no list kept by hand.
 * @param path - The request path, without its query string.
 */
function allowedMethods(
  app: FastifyInstance,
  methods: ReadonlySet<HTTPMethods>,
  path: string,
): HTTPMethods[] {
  // Fastify types the result of findRoute as never null, but it is null when no route matches.
  return [...methods]
    .filter((method) => app.findRoute({
      method,
      url: path,
    }) as unknown !== null)
    .sort((
      left,
      right,
    ) => left.localeCompare(right));
}

/**
 * Answers a request no route serves: a 405 with `Allow` for a known path, a 404 otherwise.
 *
 * @remarks
 * Fastify sends both cases to the not-found handler; the router, asked with
 * every registered method, tells a known path from an unknown one.
 */
function sendUnrouted(
  app: FastifyInstance,
  methods: ReadonlySet<HTTPMethods>,
  request: FastifyRequest,
  reply: FastifyReply,
): FastifyReply {
  const path = request.url.split('?')[0] ?? '';

  const allowed = allowedMethods(
    app,
    methods,
    path,
  );

  if (allowed.length === 0) {
    return sendProblem(
      request,
      reply,
      problemBody(
        'route_not_found',
        `no route matches ${request.method} ${path}`,
      ),
    );
  }

  const allow = allowed.join(', ');

  void reply.header(
    'Allow',
    allow,
  );

  return sendProblem(
    request,
    reply,
    problemBody(
      'method_not_allowed',
      `${request.method} is not supported on ${path}; it supports ${allow}`,
    ),
  );
}

/** Options of {@link buildApp}. */
export interface AppOptions {
  /** Turns on Fastify's request log. */
  logger?: boolean;
}

/**
 * Builds the HTTP API over a {@link LedgerService}.
 *
 * @remarks
 * The public routes are under `/v1` and follow `.context/docs/api-conventions.md`:
 * snake_case JSON, problem details (`application/problem+json`) for every
 * error, `X-Request-Id` on every response. Every write requires an
 * `Idempotency-Key` header, and a response replayed from a stored outcome
 * carries `Idempotent-Replayed: true`. A known path called with a method it
 * does not support is a 405 with `Allow`. The contract is served at
 * `/v1/openapi.json`.
 *
 * @param service - The use cases the routes call.
 * @param options - Server options; see {@link AppOptions}.
 */
export function buildApp(
  service: LedgerService,
  options: AppOptions = {},
): FastifyInstance {
  const app = Fastify({
    logger: options.logger ?? false,
    requestIdHeader: false,
    genReqId: (request) => requestIdFrom(request.headers['x-request-id']),
  });

  app.addContentTypeParser(
    MERGE_PATCH_MEDIA_TYPE,
    { parseAs: 'string' },
    app.getDefaultJsonParser(
      'error',
      'error',
    ),
  );

  app.addHook(
    'onRequest',
    (
      request,
      _reply,
      done,
    ) => {
      done(acceptsJson(request.headers.accept)
        ? undefined
        : new HttpProblem(
            'not_acceptable',
            PROBLEMS.not_acceptable.example,
          ));
    },
  );

  app.addHook(
    'onSend',
    async (
      request,
      reply,
    ) => {
      void reply.header(
        'X-Request-Id',
        request.id,
      );

      if (!reply.hasHeader(CACHE_CONTROL)) {
        void reply.header(
          CACHE_CONTROL,
          NO_STORE,
        );
      }
    },
  );

  const methods = new Set<HTTPMethods>();

  app.addHook(
    'onRoute',
    (route) => {
      for (const method of [route.method].flat()) {
        methods.add(method);
      }
    },
  );

  routeAccounts(
    app,
    service,
  );

  routeReservations(
    app,
    service,
  );

  routeOperational(
    app,
    service,
  );

  app.setNotFoundHandler((
    request,
    reply,
  ) => sendUnrouted(
    app,
    methods,
    request,
    reply,
  ));

  app.setErrorHandler(handleError);

  return app;
}
