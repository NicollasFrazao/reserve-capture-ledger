import { LedgerError } from '../domain/errors.js';

/** The Idempotency-Key was already used for a different request (another payload or another operation). */
export class IdempotencyKeyReused extends LedgerError {
  readonly code = 'idempotency_key_reused';

  /**
   * Builds the failure for a key that arrives again with another request.
   *
   * @param key - The Idempotency-Key the client sent again.
   */
  constructor(key: string) {
    super(
      `idempotency key ${key} was already used for a different request`,
      { key },
    );
  }
}

/**
 * Another request holding the same Idempotency-Key is still running, and did
 * not finish within the time a duplicate waits for it.
 *
 * @remarks
 * Never stored as an outcome: the original request decides the outcome, and
 * the client retries to read it.
 */
export class RequestInFlight extends LedgerError {
  readonly code = 'request_in_flight';

  /**
   * Builds the failure for a duplicate that gave up waiting on the original request.
   *
   * @param key - The key the running request holds.
   */
  constructor(key: string) {
    super(
      `a request with idempotency key ${key} is still in flight`,
      { key },
    );
  }
}

/** A reservation's time to live is not a whole number of seconds within the allowed range. */
export class InvalidTtl extends LedgerError {
  readonly code = 'invalid_ttl';

  /**
   * Builds the failure for a time to live outside `1..max` seconds.
   *
   * @param ttlSeconds - The rejected value.
   * @param max - The largest value allowed.
   */
  constructor(
    ttlSeconds: number,
    max: number,
  ) {
    super(
      `the time to live must be a whole number of seconds between 1 and ${max}, got ${ttlSeconds}`,
      {
        ttlSeconds,
        max,
      },
    );
  }
}
