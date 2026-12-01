import type { CancellationToken } from '../../../core/src/common/CancellationToken.js';
import type { FetchLike } from './FetchLike.js';
import type { FetchResponse } from './FetchResponse.js';
import { assertDestinationAllowed, isHttpUrl, type NetworkAccessPolicy } from './networkPolicy.js';

export {
  assertDestinationAllowed,
  isHttpUrl,
  isNonPublicIp,
  type NetworkAccessPolicy,
} from './networkPolicy.js';

export const MAX_DOWNLOAD_BYTES = 200_000;
export const MAX_REDIRECTS = 5;

/** Wraps globalThis.fetch into FetchLike with per-hop destination validation. */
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

        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get('location');
          if (!location) {
            return {
              status: response.status,
              contentType: response.headers.get('content-type') ?? '',
              body: await response.text(),
            };
          }
          if (hops === maxRedirects) {
            throw new Error(`Exceeded maximum redirect count (${maxRedirects}).`);
          }
          const nextUrl = new URL(location, currentUrl).toString();
          await assertDestinationAllowed(nextUrl, policy);
          currentUrl = nextUrl;
          continue;
        }

        return {
          status: response.status,
          contentType: response.headers.get('content-type') ?? '',
          body: await response.text(),
        };
      }
      throw new Error('Redirect loop detected.');
    },
  };
}

/** Fetches a URL with network policy validation, hard download cap, timeout, and cancellation. */
export async function fetchBounded(
  fetchImpl: FetchLike,
  url: string,
  options: {
    readonly maxBytes?: number;
    readonly timeoutMs?: number;
    readonly policy?: NetworkAccessPolicy;
  },
  cancellation: CancellationToken,
): Promise<FetchResponse> {
  cancellation.throwIfCancellationRequested();
  await assertDestinationAllowed(url, options.policy);

  const controller = new AbortController();
  if (cancellation.isCancellationRequested) {
    controller.abort();
  }
  const onCancel = cancellation.onCancellationRequested(() => controller.abort());
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 15_000);
  try {
    const response = await fetchImpl.fetch(url, controller.signal);
    cancellation.throwIfCancellationRequested();
    if (response.body.length > (options.maxBytes ?? MAX_DOWNLOAD_BYTES)) {
      throw new Error(
        `Response exceeds the ${options.maxBytes ?? MAX_DOWNLOAD_BYTES} byte download cap.`,
      );
    }
    return response;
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
