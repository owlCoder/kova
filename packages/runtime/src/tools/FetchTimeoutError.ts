export class FetchTimeoutError extends Error {
  readonly code = 'RequestTimeout';

  constructor(timeoutMs: number) {
    super(`Request timed out after ${timeoutMs} ms.`);
    this.name = 'FetchTimeoutError';
  }
}
