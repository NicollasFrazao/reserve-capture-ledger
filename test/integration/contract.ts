import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import type { FastifyInstance } from 'fastify';
import { expect } from 'vitest';
import { buildOpenApiDocument } from '../../src/http/openapi.js';

// Checks every response of the HTTP suite against the OpenAPI document: an
// undocumented route, status, header or field is a violation, and so is a
// documented required header that is missing.

interface DocumentedResponse {
  headers?: Record<string, { $ref: string }>;
  content?: Record<string, { schema: { $ref: string } }>;
}

interface DocumentedOperation {
  responses: Record<string, DocumentedResponse>;
}

interface DocumentedHeader {
  required?: boolean;
}

interface OpenApi {
  paths: Record<string, Record<string, DocumentedOperation>>;
  components: { headers: Record<string, DocumentedHeader> };
}

const document = buildOpenApiDocument() as unknown as OpenApi;

// ajv-formats is a CommonJS module whose default export is the plugin.
const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;

const ajv = addFormats(new Ajv2020({
  strict: false,
  allErrors: true,
}));

ajv.addSchema(
  document,
  'openapi',
);

/** Headers every HTTP response may carry whatever the document says. */
const TRANSPORT_HEADERS = new Set([
  'content-type',
  'content-length',
  'date',
  'connection',
  'keep-alive',
  'transfer-encoding',
]);

const violations: string[] = [];

function validateBody(
  label: string,
  ref: string,
  body: unknown,
): void {
  const validate = ajv.compile({ $ref: `openapi${ref}` });

  if (!validate(body)) {
    violations.push(`${label}: body does not match ${ref}: ${ajv.errorsText(validate.errors)}`);
  }
}

function checkHeaders(
  label: string,
  documented: DocumentedResponse,
  headers: Record<string, unknown>,
): void {
  const names = Object.entries(documented.headers ?? {}).map(([
    name,
    { $ref },
  ]) => ({
    name: name.toLowerCase(),
    required: document.components.headers[$ref.split('/').pop() ?? '']?.required === true,
  }));

  for (const {
    name,
    required,
  } of names) {
    if (
      required
      && headers[name] === undefined
    ) {
      violations.push(`${label}: documented header ${name} is missing`);
    }
  }

  for (const name of Object.keys(headers)) {
    if (
      !TRANSPORT_HEADERS.has(name)
      && !names.some((header) => header.name === name)
    ) {
      violations.push(`${label}: header ${name} is not documented`);
    }
  }
}

function checkContent(
  label: string,
  documented: DocumentedResponse,
  contentType: string | undefined,
  payload: string,
): void {
  if (documented.content === undefined) {
    if (payload !== '') {
      violations.push(`${label}: a body where the document has none`);
    }

    return;
  }

  const mediaType = contentType?.split(';')[0]?.trim() ?? '';
  const content = documented.content[mediaType];

  if (content === undefined) {
    violations.push(`${label}: media type ${mediaType} is not documented`);

    return;
  }

  validateBody(
    label,
    content.schema.$ref,
    JSON.parse(payload) as unknown,
  );
}

/** What the contract check needs of one response. */
interface ObservedResponse {
  method: string;
  route: string | undefined;
  url: string;
  status: number;
  headers: Record<string, unknown>;
  payload: string;
}

function check(response: ObservedResponse): void {
  const path = response.route?.replaceAll(
    /:(\w+)/g,
    '{$1}',
  );

  const label = `${response.method} ${response.url} -> ${response.status}`;
  const operation = path === undefined ? undefined : document.paths[path]?.[response.method.toLowerCase()];

  if (operation === undefined) {
    // No route matched: the 404 or 406 of an unknown URL, and the 405 of a
    // method a known path does not support, are still problem documents.
    validateBody(
      label,
      '#/components/schemas/Problem',
      JSON.parse(response.payload) as unknown,
    );

    return;
  }

  const documented = operation.responses[String(response.status)];

  if (documented === undefined) {
    violations.push(`${label}: status not documented`);

    return;
  }

  checkHeaders(
    label,
    documented,
    response.headers,
  );

  checkContent(
    label,
    documented,
    response.headers['content-type'] as string | undefined,
    response.payload,
  );
}

/** Checks every response `app` sends against the document; read the result with {@link expectContractKept}. */
export function watchContract(app: FastifyInstance): void {
  app.addHook(
    'onSend',
    async (
      request,
      reply,
      payload,
    ) => {
      check({
        method: request.method,
        route: request.routeOptions.url,
        url: request.url,
        status: reply.statusCode,
        headers: reply.getHeaders(),
        payload: typeof payload === 'string' ? payload : '',
      });

      return payload;
    },
  );
}

/** Fails on every response sent since the last call that broke the contract, then starts over. */
export function expectContractKept(): void {
  const found = violations.splice(0);

  expect(found).toEqual([]);
}
