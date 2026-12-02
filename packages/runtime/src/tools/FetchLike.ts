import type { FetchResponse } from './FetchResponse.js';

/** Injectable HTTP client; production uses globalThis.fetch, tests use fakes or streams. */
export interface FetchLike {
  fetch(url: string, signal: AbortSignal): Promise<FetchResponse>;
}
