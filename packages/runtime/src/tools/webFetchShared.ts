import type { CancellationToken } from '../../../core/src/common/CancellationToken.js';
import { DownloadLimitError } from './DownloadLimitError.js';
import type { FetchLike } from './FetchLike.js';
import type { FetchResponse } from './FetchResponse.js';
import { FetchTimeoutError } from './FetchTimeoutError.js';
import { assertDestinationAllowed, isHttpUrl, type NetworkAccessPolicy } from './networkPolicy.js';
export { DownloadLimitError, FetchTimeoutError };

export {
  assertDestinationAllowed,
  isHttpUrl,
  isNonPublicIp,
  type NetworkAccessPolicy,
} from './networkPolicy.js';

export const MAX_DOWNLOAD_BYTES = 200_000;
export const MAX_REDIRECTS = 5;

export interface BoundedFetchResponse {
  readonly status: number;
  readonly contentType: string;
  readonly body: string;
  readonly byteLength: number;
}

function parseContentLengthHeader(value: string | null): number | undefined {
  if (!value) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

async function readStreamBounded(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  declaredLength: number | undefined,
  abortController: AbortController,
  cancellation: CancellationToken,
): Promise<{ readonly text: string; readonly byteLength: number }> {
  if (declaredLength !== undefined && declaredLength > maxBytes) {
    abortController.abort();
    await stream.cancel().catch(() => {});
    throw new DownloadLimitError(maxBytes);
  }

  const reader = stream.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: false });
  let totalBytes = 0;
  let text = '';

  try {
    while (true) {
      if (cancellation.isCancellationRequested) {
        await reader.cancel().catch(() => {});
        cancellation.throwIfCancellationRequested();
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;

      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        abortController.abort();
        await reader.cancel().catch(() => {});
        throw new DownloadLimitError(maxBytes);
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return { text, byteLength: totalBytes };
  } finally {
    reader.releaseLock();
  }
}

async function materializeBodyBounded(
  response: FetchResponse,
  maxBytes: number,
  abortController: AbortController,
  cancellation: CancellationToken,
): Promise<{ readonly text: string; readonly byteLength: number }> {
  if (response.contentLength !== undefined && response.contentLength > maxBytes) {
    if (response.body instanceof ReadableStream) {
      await response.body.cancel().catch(() => {});
    }
    abortController.abort();
    throw new DownloadLimitError(maxBytes);
  }

  if (response.body instanceof ReadableStream) {
    return readStreamBounded(
      response.body,
      maxBytes,
      response.contentLength,
      abortController,
      cancellation,
    );
  }

  if (response.body instanceof Uint8Array) {
    const byteLength = response.body.byteLength;
    if (byteLength > maxBytes) {
      throw new DownloadLimitError(maxBytes);
    }
    const decoder = new TextDecoder('utf-8', { fatal: false });
    return { text: decoder.decode(response.body), byteLength };
  }

  const byteLength = Buffer.byteLength(response.body, 'utf8');
  if (byteLength > maxBytes) {
    throw new DownloadLimitError(maxBytes);
  }
  return { text: response.body, byteLength };
}

function buildFetchResponse(
  status: number,
  contentType: string,
  body: FetchResponse['body'],
  contentLength: number | undefined,
): FetchResponse {
  return {
    status,
    contentType,
    body,
    ...(contentLength !== undefined ? { contentLength } : {}),
  };
}

/** Wraps globalThis.fetch into FetchLike with per-hop destination validation and streaming body. */
export function defaultFetch(policy: NetworkAccessPolicy = {}): FetchLike {
  const maxRedirects = policy.maxRedirects ?? MAX_REDIRECTS;
  return {
    async fetch(url, signal) {
      let currentUrl = url;
      for (let hops = 0; hops <= maxRedirects; hops++) {
        await assertDestinationAllowed(currentUrl, policy);
        const response = await fetch(currentUrl, {
          signal,
          redirect: 'manual',
          headers: { 'user-agent': 'kova-local-agent/1.0 (+https://github.com/owlCoder/kova)' },
        });
        const contentLength = parseContentLengthHeader(response.headers.get('content-length'));

        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get('location');
          await response.body?.cancel().catch(() => {});
          if (!location) {
            return buildFetchResponse(
              response.status,
              response.headers.get('content-type') ?? '',
              '',
              contentLength,
            );
          }
          if (hops === maxRedirects) {
            throw new Error(`Exceeded maximum redirect count (${maxRedirects}).`);
          }
          const nextUrl = new URL(location, currentUrl).toString();
          await assertDestinationAllowed(nextUrl, policy);
          currentUrl = nextUrl;
          continue;
        }

        return buildFetchResponse(
          response.status,
          response.headers.get('content-type') ?? '',
          response.body ?? '',
          contentLength,
        );
      }
      throw new Error('Redirect loop detected.');
    },
  };
}

/** Fetches a URL with network policy validation, streaming byte cap, timeout, and cancellation. */
export async function fetchBounded(
  fetchImpl: FetchLike,
  url: string,
  options: {
    readonly maxBytes?: number;
    readonly timeoutMs?: number;
    readonly policy?: NetworkAccessPolicy;
  },
  cancellation: CancellationToken,
): Promise<BoundedFetchResponse> {
  cancellation.throwIfCancellationRequested();
  await assertDestinationAllowed(url, options.policy);

  const maxBytes = options.maxBytes ?? MAX_DOWNLOAD_BYTES;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const controller = new AbortController();
  let timedOut = false;

  if (cancellation.isCancellationRequested) {
    controller.abort();
  }
  const onCancel = cancellation.onCancellationRequested(() => controller.abort());
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    const response = await fetchImpl.fetch(url, controller.signal);
    cancellation.throwIfCancellationRequested();
    if (timedOut) {
      throw new FetchTimeoutError(timeoutMs);
    }

    const { text, byteLength } = await materializeBodyBounded(
      response,
      maxBytes,
      controller,
      cancellation,
    );
    cancellation.throwIfCancellationRequested();
    if (timedOut) {
      throw new FetchTimeoutError(timeoutMs);
    }

    return {
      status: response.status,
      contentType: response.contentType,
      body: text,
      byteLength,
    };
  } catch (error) {
    if (cancellation.isCancellationRequested) {
      cancellation.throwIfCancellationRequested();
    }
    if (timedOut && !(error instanceof DownloadLimitError)) {
      throw new FetchTimeoutError(timeoutMs);
    }
    throw error;
  } finally {
    clearTimeout(timer);
    onCancel.dispose();
  }
}

const ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&nbsp;': ' ',
};

/** Converts HTML to plain text: drops script/style, tags become whitespace, entities decode. */
export function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(?:amp|lt|gt|quot|nbsp|#39);/g, (entity) => ENTITIES[entity] ?? ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function wrapUntrustedWebContent(content: string): string {
  return `[UNTRUSTED_EXTERNAL_WEB_CONTENT]\n${content}\n[/UNTRUSTED_EXTERNAL_WEB_CONTENT]`;
}

export interface SearchHit {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
}

/** Parses DuckDuckGo HTML results into plain hits; no API key needed. */
export function parseSearchHits(html: string, maxResults: number): SearchHit[] {
  const hits: SearchHit[] = [];
  const block =
    /<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?<a[^>]+class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;
  while ((match = block.exec(html)) !== null && hits.length < maxResults) {
    const url = decodeURIComponent(match[1] ?? '')
      .replace(/^\/\/duckduckgo\.com\/l\/\?uddg=/, '')
      .replace(/&amp;/g, '&')
      .split('&rut=')[0]!;
    if (!isHttpUrl(url)) continue;
    hits.push({
      title: htmlToText(match[2] ?? ''),
      url,
      snippet: htmlToText(match[3] ?? ''),
    });
  }
  return hits;
}
