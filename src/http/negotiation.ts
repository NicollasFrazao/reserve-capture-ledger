import { createHash, randomUUID } from 'node:crypto';

/** The media type of every successful body. */
export const JSON_MEDIA_TYPE = 'application/json';

/** The media type a `PATCH` body must have (RFC 7396). */
export const MERGE_PATCH_MEDIA_TYPE = 'application/merge-patch+json';

/** The media ranges that cover a JSON body, success or problem. */
const ACCEPTABLE_RANGES = new Set([
  '*/*',
  'application/*',
  JSON_MEDIA_TYPE,
  'application/problem+json',
]);

const ETAG_LENGTH = 27;

/** A request id the caller may choose: visible, log-safe characters only. */
const REQUEST_ID_PATTERN = /^[\w.:-]{1,128}$/;

/** Extracts the media type of a `Content-Type` header, lowercase and without parameters; undefined when absent. */
export function mediaTypeOf(contentType: string | undefined): string | undefined {
  return contentType?.split(';')[0]?.trim().toLowerCase();
}

function isRefused(parameters: readonly string[]): boolean {
  return parameters.some((parameter) => {
    const [
      name,
      value,
    ] = parameter.split('=').map((part) => part.trim());

    return name === 'q' && Number(value) === 0;
  });
}

/**
 * Tells whether an `Accept` header admits a JSON body.
 *
 * @remarks
 * A missing header admits anything. A range with `q=0` is a refusal, so it
 * does not count.
 */
export function acceptsJson(accept: string | undefined): boolean {
  if (
    accept === undefined
    || accept.trim() === ''
  ) {
    return true;
  }

  return accept.split(',').some((range) => {
    const [
      mediaRange = '',
      ...parameters
    ] = range.split(';');

    return (
      ACCEPTABLE_RANGES.has(mediaRange.trim().toLowerCase())
      && !isRefused(parameters)
    );
  });
}

/** Computes a strong entity tag over a serialized body. */
export function entityTag(body: string): string {
  const digest = createHash('sha256').update(body).digest('base64url');

  return `"${digest.slice(
    0,
    ETAG_LENGTH,
  )}"`;
}

/** Tells whether an `If-None-Match` header names `tag` (weak comparison, RFC 9110) or is `*`. */
export function matchesNoneMatch(
  ifNoneMatch: string | undefined,
  tag: string,
): boolean {
  if (ifNoneMatch === undefined) {
    return false;
  }

  return ifNoneMatch.split(',').some((candidate) => {
    const trimmed = candidate.trim();

    return (
      trimmed === '*'
      || trimmed.replace(
        /^W\//,
        '',
      ) === tag
    );
  });
}

/** Returns the caller's `X-Request-Id` when it is valid, a new UUID otherwise. */
export function requestIdFrom(header: string | string[] | undefined): string {
  return typeof header === 'string' && REQUEST_ID_PATTERN.test(header) ? header : randomUUID();
}
