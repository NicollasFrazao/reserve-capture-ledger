// Lints the OpenAPI document the app serves, as part of `npm run lint`. The
// document is built from the code, so this lints the contract as clients see
// it, not a copy that could drift.
import { createConfig, lintFromString } from '@redocly/openapi-core';
import { buildOpenApiDocument } from '../src/http/openapi.js';

const config = await createConfig({ extends: ['recommended-strict'] });

const problems = await lintFromString({
  source: JSON.stringify(
    buildOpenApiDocument(),
    null,
    2,
  ),
  absoluteRef: 'openapi.json',
  config,
});

for (const problem of problems) {
  const where = problem.location.map((location) => location.pointer ?? '').join(', ');

  console.error(`${problem.severity} ${problem.ruleId}: ${problem.message} (${where})`);
}

if (problems.length > 0) {
  process.exitCode = 1;
} else {
  console.log('openapi.json: no problems');
}
