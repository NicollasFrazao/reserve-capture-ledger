import { z } from 'zod';
import { HttpStatus, PROBLEM_MEDIA_TYPE, type ProblemCode, PROBLEMS, problemType } from './problems.js';
import { JSON_MEDIA_TYPE, MERGE_PATCH_MEDIA_TYPE } from './negotiation.js';
import {
  accountParams,
  accountResource,
  creditRequest,
  healthResource,
  idempotencyKeyHeader,
  problemResource,
  reservationParams,
  reservationPatch,
  reservationResource,
  reserveRequest,
} from './schemas.js';

/** The OpenAPI document: plain JSON. */
export type OpenApiDocument = Record<string, unknown>;

type Json = Record<string, unknown>;

const ADR_URL = 'https://github.com/NicollasFrazao/reserve-capture-ledger/blob/master/.context/docs/adr/0004-rest-resources-capture-and-release-as-a-patch.md';
const EXAMPLE_REQUEST_ID = '0b5e2c8e-5d0a-4a6f-9d43-6f1f2b2f7c11';
const COMPONENT_PREFIX = '#/components/schemas/';
const HEADER_PREFIX = '#/components/headers/';
const PARAMETER_PREFIX = '#/components/parameters/';
const REPLAYED_HEADER = 'Idempotent-Replayed';
const RETRY_AFTER_HEADER = 'Retry-After';

const reference = (
  prefix: string,
  name: string,
): Json => ({ $ref: `${prefix}${name}` });

/** Removes from a generated JSON Schema the keys that only a standalone document carries. */
function embedded(schema: Json): Json {
  const copy = { ...schema };

  delete copy.$schema;
  delete copy.$id;

  return copy;
}

/** Converts a zod schema to the JSON Schema embedded in the document. */
const jsonSchema = (schema: z.ZodType): Json => embedded(z.toJSONSchema(schema));

/** The schemas the document names, by component name. */
const COMPONENTS: Readonly<Record<string, z.ZodType>> = {
  CreditRequest: creditRequest,
  ReserveRequest: reserveRequest,
  ReservationPatch: reservationPatch,
  Account: accountResource,
  Reservation: reservationResource,
  Health: healthResource,
  Problem: problemResource,
};

/** Builds the named schemas as OpenAPI components that reference one another. */
function componentSchemas(): Json {
  const registry = z.registry<{ id: string }>();

  for (const [
    id,
    schema,
  ] of Object.entries(COMPONENTS)) {
    registry.add(
      schema,
      { id },
    );
  }

  const { schemas } = z.toJSONSchema(
    registry,
    { uri: (id) => `${COMPONENT_PREFIX}${id}` },
  );

  return Object.fromEntries(Object.entries(schemas).map(([
    id,
    schema,
  ]) => [
    id,
    embedded(schema as Json),
  ]));
}

const headers: Json = {
  'X-Request-Id': {
    description: 'The id of this request: the caller\'s `X-Request-Id` when valid, a new one otherwise',
    required: true,
    schema: { type: 'string' },
  },
  'Cache-Control': {
    description: '`private, no-cache` on a read (revalidate with `If-None-Match`), `private, no-store` otherwise',
    required: true,
    schema: { type: 'string' },
  },
  ETag: {
    description: 'The version of the resource, for `If-None-Match`',
    required: true,
    schema: { type: 'string' },
  },
  Location: {
    description: 'The URL of the created resource',
    required: true,
    schema: { type: 'string' },
  },
  [REPLAYED_HEADER]: {
    description: '`true` when the response replays the stored outcome of an earlier request with the same key',
    schema: {
      type: 'string',
      enum: ['true'],
    },
  },
  [RETRY_AFTER_HEADER]: {
    description: 'Seconds to wait before retrying; sent with `request_in_flight` and `service_unavailable`',
    schema: { type: 'string' },
  },
};

const parameters: Json = {
  IdempotencyKey: {
    name: 'Idempotency-Key',
    in: 'header',
    required: true,
    description: 'Required: the operation moves money. Keys are global and kept indefinitely; a key reused with another body is a 422, one whose first request is still running is a 409',
    schema: jsonSchema(idempotencyKeyHeader),
  },
  RequestId: {
    name: 'X-Request-Id',
    in: 'header',
    required: false,
    description: 'The caller\'s id for this request, echoed back: letters, digits, `_`, `-`, `.` or `:`, up to 128',
    schema: { type: 'string' },
  },
  IfNoneMatch: {
    name: 'If-None-Match',
    in: 'header',
    required: false,
    description: 'An `ETag` the caller holds; a match is answered 304 with no body',
    schema: { type: 'string' },
  },
  AccountId: {
    name: 'id',
    in: 'path',
    required: true,
    schema: jsonSchema(accountParams.shape.id),
  },
  ReservationId: {
    name: 'id',
    in: 'path',
    required: true,
    schema: jsonSchema(reservationParams.shape.id),
  },
};

function responseHeaders(
  names: readonly string[],
  isWrite: boolean,
): Json {
  const all = [
    'X-Request-Id',
    'Cache-Control',
    ...names,
    ...(isWrite ? [REPLAYED_HEADER] : []),
  ];

  return Object.fromEntries(all.map((name) => [
    name,
    reference(
      HEADER_PREFIX,
      name,
    ),
  ]));
}

function exampleProblem(code: ProblemCode): Json {
  const kind = PROBLEMS[code];

  return {
    type: problemType(code),
    title: kind.title,
    status: kind.status,
    detail: kind.example,
    code,
    request_id: EXAMPLE_REQUEST_ID,
    ...(code === 'validation_failed'
      ? {
          errors: [
            {
              pointer: '/amount',
              detail: 'Too small: expected number to be >0',
            },
          ],
        }
      : {}),
  };
}

/** Groups problem codes by status: one OpenAPI response per status, one example per code. */
function problemResponses(
  codes: readonly ProblemCode[],
  isWrite: boolean,
): Json {
  const byStatus = new Map<number, ProblemCode[]>();

  for (const code of codes) {
    const { status } = PROBLEMS[code];

    byStatus.set(
      status,
      [
        ...(byStatus.get(status) ?? []),
        code,
      ],
    );
  }

  return Object.fromEntries([...byStatus].map(([
    status,
    group,
  ]) => {
    const retries = group.some((code) => code === 'request_in_flight' || code === 'service_unavailable');

    return [
      String(status),
      {
        description: group.map((code) => `\`${code}\``).join(', '),
        headers: responseHeaders(
          retries ? [RETRY_AFTER_HEADER] : [],
          isWrite,
        ),
        content: {
          [PROBLEM_MEDIA_TYPE]: {
            schema: reference(
              COMPONENT_PREFIX,
              'Problem',
            ),
            examples: Object.fromEntries(group.map((code) => [
              code,
              {
                summary: PROBLEMS[code].title,
                value: exampleProblem(code),
              },
            ])),
          },
        },
      },
    ];
  }));
}

/** What a route answers when it succeeds. */
interface Success {
  status: number;
  description: string;
  schema: string;
  headers?: string[];
  example: Json;
}

/** One operation of the document. */
interface Operation {
  id: string;
  summary: string;
  description: string;
  tag: string;
  parameters: string[];
  requestBody?: {
    mediaType: string;
    schema: string;
    examples: Record<string, Json>;
  };
  success: Success;
  problems: ProblemCode[];
}

const ALWAYS: readonly ProblemCode[] = [
  'not_acceptable',
  'internal_error',
];

const WRITE_PROBLEMS: readonly ProblemCode[] = [
  'malformed_request',
  'idempotency_key_required',
  'request_in_flight',
  'payload_too_large',
  'unsupported_media_type',
  'validation_failed',
  'invalid_amount',
  'idempotency_key_reused',
];

const EXAMPLE_ACCOUNT = {
  id: 'acct-42',
  balance: 10_000,
  held: 2500,
  available: 7500,
};

const EXAMPLE_RESERVATION = {
  id: 'ccaeadfb-8339-4644-ad09-5269cc2ff6a0',
  account_id: 'acct-42',
  amount: 2500,
  status: 'reserved',
  captured_amount: null,
  released_amount: null,
  expires_at: '2026-12-06T10:15:00.000Z',
  created_at: '2026-12-06T10:10:00.000Z',
  finalized_at: null,
};

function toOperation(operation: Operation): Json {
  const isWrite = operation.requestBody !== undefined;
  const { success } = operation;

  return {
    operationId: operation.id,
    summary: operation.summary,
    description: operation.description,
    tags: [operation.tag],
    security: [],
    parameters: operation.parameters.map((name) => reference(
      PARAMETER_PREFIX,
      name,
    )),
    ...(operation.requestBody === undefined
      ? {}
      : {
          requestBody: {
            required: true,
            content: {
              [operation.requestBody.mediaType]: {
                schema: reference(
                  COMPONENT_PREFIX,
                  operation.requestBody.schema,
                ),
                examples: operation.requestBody.examples,
              },
            },
          },
        }),
    responses: {
      [String(success.status)]: {
        description: success.description,
        headers: responseHeaders(
          success.headers ?? [],
          isWrite,
        ),
        content: {
          [JSON_MEDIA_TYPE]: {
            schema: reference(
              COMPONENT_PREFIX,
              success.schema,
            ),
            example: success.example,
          },
        },
      },
      ...(success.headers?.includes('ETag') === true
        ? {
            [String(HttpStatus.notModified)]: {
              description: 'The `If-None-Match` names the current `ETag`; no body',
              headers: responseHeaders(
                ['ETag'],
                false,
              ),
            },
          }
        : {}),
      ...problemResponses(
        [
          ...operation.problems,
          ...ALWAYS,
        ],
        isWrite,
      ),
    },
  };
}

const exampleOf = (value: Json): Json => ({ value });

const OPERATIONS: Record<string, Record<string, Operation>> = {
  '/v1/accounts/{id}/credits': {
    post: {
      id: 'creditAccount',
      summary: 'Top up an account',
      description: `Adds \`amount\` to the account, opening it on its first credit, and answers the account after the credit. A credit is an entry of the ledger, not a resource with its own URL, so there is no \`Location\` ([ADR 0004](${ADR_URL})).`,
      tag: 'accounts',
      parameters: [
        'AccountId',
        'IdempotencyKey',
        'RequestId',
      ],
      requestBody: {
        mediaType: JSON_MEDIA_TYPE,
        schema: 'CreditRequest',
        examples: { credit: exampleOf({ amount: 10_000 }) },
      },
      success: {
        status: HttpStatus.created,
        description: 'Credited; the account after the credit',
        schema: 'Account',
        example: {
          ...EXAMPLE_ACCOUNT,
          held: 0,
          available: 10_000,
        },
      },
      problems: [...WRITE_PROBLEMS],
    },
  },
  '/v1/accounts/{id}': {
    get: {
      id: 'getAccount',
      summary: 'Read an account',
      description: 'The balance, the held amount and what is available. Revalidate with `If-None-Match`.',
      tag: 'accounts',
      parameters: [
        'AccountId',
        'IfNoneMatch',
        'RequestId',
      ],
      success: {
        status: HttpStatus.ok,
        description: 'The account',
        schema: 'Account',
        headers: ['ETag'],
        example: EXAMPLE_ACCOUNT,
      },
      problems: [
        'account_not_found',
        'validation_failed',
      ],
    },
  },
  '/v1/reservations': {
    post: {
      id: 'createReservation',
      summary: 'Reserve part of an account balance',
      description: 'Holds `amount` of the available balance until the reservation is captured, released or expires.',
      tag: 'reservations',
      parameters: [
        'IdempotencyKey',
        'RequestId',
      ],
      requestBody: {
        mediaType: JSON_MEDIA_TYPE,
        schema: 'ReserveRequest',
        examples: {
          reserve: exampleOf({
            account_id: 'acct-42',
            amount: 2500,
            ttl_seconds: 300,
          }),
        },
      },
      success: {
        status: HttpStatus.created,
        description: 'Reserved; the new reservation',
        schema: 'Reservation',
        headers: ['Location'],
        example: EXAMPLE_RESERVATION,
      },
      problems: [
        ...WRITE_PROBLEMS,
        'insufficient_funds',
        'account_not_found',
        'invalid_ttl',
      ],
    },
  },
  '/v1/reservations/{id}': {
    get: {
      id: 'getReservation',
      summary: 'Read a reservation',
      description: 'The reservation, with its status and amounts. Revalidate with `If-None-Match`.',
      tag: 'reservations',
      parameters: [
        'ReservationId',
        'IfNoneMatch',
        'RequestId',
      ],
      success: {
        status: HttpStatus.ok,
        description: 'The reservation',
        schema: 'Reservation',
        headers: ['ETag'],
        example: EXAMPLE_RESERVATION,
      },
      problems: [
        'reservation_not_found',
        'validation_failed',
      ],
    },
    patch: {
      id: 'updateReservation',
      summary: 'Capture or release a reservation',
      description: `A JSON Merge Patch of the reservation's \`status\`: \`captured\` with \`captured_amount\` charges that much and releases the rest; \`released\` cancels the hold. A reservation leaves \`reserved\` once. \`If-Match\` is not honoured: the only change a reservation accepts is that one transition ([ADR 0004](${ADR_URL})).`,
      tag: 'reservations',
      parameters: [
        'ReservationId',
        'IdempotencyKey',
        'RequestId',
      ],
      requestBody: {
        mediaType: MERGE_PATCH_MEDIA_TYPE,
        schema: 'ReservationPatch',
        examples: {
          capture: exampleOf({
            status: 'captured',
            captured_amount: 1800,
          }),
          release: exampleOf({ status: 'released' }),
        },
      },
      success: {
        status: HttpStatus.ok,
        description: 'Captured or released; the reservation',
        schema: 'Reservation',
        example: {
          ...EXAMPLE_RESERVATION,
          status: 'captured',
          captured_amount: 1800,
          released_amount: 700,
          finalized_at: '2026-12-06T10:12:00.000Z',
        },
      },
      problems: [
        ...WRITE_PROBLEMS,
        'reservation_not_found',
        'invalid_transition',
        'reservation_expired',
        'capture_exceeds_reservation',
      ],
    },
  },
  '/v1/openapi.json': {
    get: {
      id: 'getOpenApiDocument',
      summary: 'Read this document',
      description: 'The OpenAPI 3.1 document, generated from the schemas that validate the requests.',
      tag: 'contract',
      parameters: ['RequestId'],
      success: {
        status: HttpStatus.ok,
        description: 'The OpenAPI document',
        schema: 'OpenApiDocument',
        example: { openapi: '3.1.0' },
      },
      problems: [],
    },
  },
  '/health/live': {
    get: {
      id: 'checkLiveness',
      summary: 'Liveness probe',
      description: 'The process answers. Operational: outside `/v1` and its compatibility promise.',
      tag: 'operational',
      parameters: ['RequestId'],
      success: {
        status: HttpStatus.ok,
        description: 'Alive',
        schema: 'Health',
        example: { status: 'ok' },
      },
      problems: [],
    },
  },
  '/health/ready': {
    get: {
      id: 'checkReadiness',
      summary: 'Readiness probe',
      description: 'The process and PostgreSQL answer. Operational: outside `/v1` and its compatibility promise.',
      tag: 'operational',
      parameters: ['RequestId'],
      success: {
        status: HttpStatus.ok,
        description: 'Ready',
        schema: 'Health',
        example: { status: 'ok' },
      },
      problems: ['service_unavailable'],
    },
  },
};

/**
 * Builds the OpenAPI 3.1 document of the API.
 *
 * @remarks
 * The schemas come from the zod schemas that validate the requests, and the
 * problems of each route from the problem catalog, so the document cannot
 * drift from the code. It is served at `/v1/openapi.json` and linted by
 * `npm run lint`.
 */
export function buildOpenApiDocument(): OpenApiDocument {
  return {
    openapi: '3.1.0',
    info: {
      title: 'reserve-capture-ledger',
      version: '1.0.0',
      summary: 'Reserve, capture and release credits against an append-only ledger',
      description: `Idempotent per-request billing. Amounts are integer minor units of one unit of credit, with no currency, and there is no authentication ([ADR 0004](${ADR_URL})). Every error is a problem details document (RFC 9457). A path below called with a method it does not list answers \`405\` \`method_not_allowed\`, a problem details document, with an \`Allow\` header naming the methods the path supports (\`HEAD\` included wherever \`GET\` is). OpenAPI has no operation to attach that response to, so it is stated here; an unknown path answers \`404\` \`route_not_found\`.`,
      license: {
        name: 'MIT',
        identifier: 'MIT',
      },
    },
    servers: [
      {
        url: '/',
        description: 'The host that serves this document',
      },
    ],
    tags: [
      {
        name: 'accounts',
        description: 'Balances, opened by their first credit',
      },
      {
        name: 'reservations',
        description: 'Holds on a balance, captured, released or expired',
      },
      {
        name: 'contract',
        description: 'This document',
      },
      {
        name: 'operational',
        description: 'Probes for the orchestrator, outside the versioned API',
      },
    ],
    paths: Object.fromEntries(Object.entries(OPERATIONS).map(([
      path,
      methods,
    ]) => [
      path,
      Object.fromEntries(Object.entries(methods).map(([
        method,
        operation,
      ]) => [
        method,
        toOperation(operation),
      ])),
    ])),
    components: {
      schemas: {
        ...componentSchemas(),
        OpenApiDocument: {
          type: 'object',
          required: ['openapi'],
          properties: { openapi: { type: 'string' } },
        },
      },
      headers,
      parameters,
    },
  };
}
