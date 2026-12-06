/** Transient failure: the message should be retried later (queue redelivery). */
export class RetryableError extends Error {
  override name = 'RetryableError';
}

/** Permanent failure: retrying will not help; the message should be dead-lettered. */
export class PermanentError extends Error {
  override name = 'PermanentError';
}
