import { describe, expect, it } from 'vitest';
import { CancellationSource } from '../../packages/core/src/common/CancellationSource.js';
import { WebFetchTool } from '../../packages/runtime/src/tools/WebFetchTool.js';
import { WebSearchTool } from '../../packages/runtime/src/tools/WebSearchTool.js';
import {
  htmlToText,
  isHttpUrl,
  parseSearchHits,
} from '../../packages/runtime/src/tools/webFetchShared.js';
import type { FetchLike } from '../../packages/runtime/src/tools/FetchLike.js';
import type { ToolCall } from '../../packages/core/src/tools/ToolCall.js';
import type { JsonObject } from '../../packages/core/src/common/JsonValue.js';
import {
  assertDestinationAllowed,
  isNonPublicIp,
} from '../../packages/runtime/src/tools/networkPolicy.js';
import {
  DownloadLimitError,
  FetchTimeoutError,
  fetchBounded,
} from '../../packages/runtime/src/tools/webFetchShared.js';

const call = (name: string, args: JsonObject): ToolCall => ({
  id: `${name}-1`,
  name,
  arguments: args,
});

const fakeFetch = (body: string, status = 200, contentType = 'text/plain'): FetchLike => ({
  async fetch() {
    return { status, contentType, body };
  },
});

const DDG_HTML = `
<html><body>
<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fdocs&amp;rut=abc">Example Docs</a>
<a class="result__snippet" href="#">How to use the <b>example</b> library &amp; more</a>
<a class="result__a" href="https://other.org/page">Other Page</a>
<a class="result__snippet" href="#">Second snippet</a>
<a class="result__a" href="javascript:alert(1)">Bad Link</a>
</body></html>`;

describe('web_fetch tool', () => {
  it('rejects non-http URLs at prepare time', async () => {
    const tool = new WebFetchTool(fakeFetch('x'));
    const result = await tool.prepare(
      call('web_fetch', { url: 'file:///etc/passwd' }),
      'ws',
      new CancellationSource(),
    );
    expect(result.status).toBe('Error');
  });

  it('fetches plain text and caps the output', async () => {
    const tool = new WebFetchTool(fakeFetch('hello world', 200));
    const prepared = await tool.prepare(
      call('web_fetch', { url: 'https://example.com/a.txt', max_characters: 5 }),
      'ws',
      new CancellationSource(),
    );
    expect(prepared.status).toBe('Ready');
    if (prepared.status !== 'Ready') return;
    const result = await tool.execute(prepared.prepared, new CancellationSource());
    expect(result.status).toBe('Success');
    expect(result.output).toContain('hello');
    expect(result.output).toContain('truncated');
  });

  it('converts HTML to readable text', async () => {
    const tool = new WebFetchTool(
      fakeFetch('<h1>Title</h1><p>Some <b>bold</b> text &amp; more</p>', 200, 'text/html'),
    );
    const prepared = await tool.prepare(
      call('web_fetch', { url: 'https://example.com' }),
      'ws',
      new CancellationSource(),
    );
    if (prepared.status !== 'Ready') throw new Error('prepare failed');
    const result = await tool.execute(prepared.prepared, new CancellationSource());
    expect(result.output).toContain('Title');
    expect(result.output).toContain('Some bold text & more');
    expect(result.output).not.toContain('<h1>');
  });

  it('reports HTTP errors', async () => {
    const tool = new WebFetchTool(fakeFetch('nope', 404));
    const prepared = await tool.prepare(
      call('web_fetch', { url: 'https://example.com/missing' }),
      'ws',
      new CancellationSource(),
    );
    if (prepared.status !== 'Ready') throw new Error('prepare failed');
    const result = await tool.execute(prepared.prepared, new CancellationSource());
    expect(result.status).toBe('Error');
    expect(result.error?.code).toBe('HttpError');
  });
});

describe('web_search tool', () => {
  it('parses results and formats them', async () => {
    const requested: string[] = [];
    const fetchImpl: FetchLike = {
      async fetch(url) {
        requested.push(url);
        return { status: 200, contentType: 'text/html', body: DDG_HTML };
      },
    };
    const tool = new WebSearchTool(fetchImpl);
    const prepared = await tool.prepare(
      call('web_search', { query: 'kova agent', max_results: 5 }),
      'ws',
      new CancellationSource(),
    );
    if (prepared.status !== 'Ready') throw new Error('prepare failed');
    const result = await tool.execute(prepared.prepared, new CancellationSource());
    expect(result.status).toBe('Success');
    expect(requested[0]).toContain('q=kova%20agent');
    expect(result.output).toContain('1. Example Docs');
    expect(result.output).toContain('https://example.com/docs');
    expect(result.output).toContain('How to use the example library & more');
    expect(result.output).toContain('2. Other Page');
    expect(result.output).not.toContain('javascript:');
  });

  it('returns a friendly message when nothing is found', async () => {
    const tool = new WebSearchTool(fakeFetch('<html><body></body></html>', 200, 'text/html'));
    const prepared = await tool.prepare(
      call('web_search', { query: 'nothing' }),
      'ws',
      new CancellationSource(),
    );
    if (prepared.status !== 'Ready') throw new Error('prepare failed');
    const result = await tool.execute(prepared.prepared, new CancellationSource());
    expect(result.output).toBe('No results for: nothing');
  });
});

describe('web helpers', () => {
  it('allows only http(s) URLs', () => {
    expect(isHttpUrl('https://example.com/x')).toBe(true);
    expect(isHttpUrl('http://127.0.0.1:11434/api')).toBe(true);
    expect(isHttpUrl('file:///etc/passwd')).toBe(false);
    expect(isHttpUrl('ftp://x')).toBe(false);
    expect(isHttpUrl('not a url')).toBe(false);
  });

  it('strips tags, scripts and entities', () => {
    expect(htmlToText('<script>evil()</script><p>a &lt;b&gt; c</p>')).toBe('a <b> c');
  });

  it('parses hits with decoded URLs and skips non-http links', () => {
    const hits = parseSearchHits(DDG_HTML, 10);
    expect(hits).toHaveLength(2);
    expect(hits[0]?.url).toBe('https://example.com/docs');
    expect(hits[1]?.title).toBe('Other Page');
  });
});

describe('P1-04 network access policy and SSRF defenses', () => {
  it('blocks loopback, private, link-local, reserved, and IPv4-mapped IPv6 addresses by default', async () => {
    expect(isNonPublicIp('127.0.0.1')).toBe(true);
    expect(isNonPublicIp('10.0.0.5')).toBe(true);
    expect(isNonPublicIp('172.16.0.1')).toBe(true);
    expect(isNonPublicIp('192.168.1.10')).toBe(true);
    expect(isNonPublicIp('169.254.169.254')).toBe(true);
    expect(isNonPublicIp('::1')).toBe(true);
    expect(isNonPublicIp('fc00::1')).toBe(true);
    expect(isNonPublicIp('fe80::1')).toBe(true);
    expect(isNonPublicIp('::ffff:127.0.0.1')).toBe(true);
    expect(isNonPublicIp('::ffff:7f00:1')).toBe(true);
    expect(isNonPublicIp('93.184.216.34')).toBe(false);

    await expect(assertDestinationAllowed('http://127.0.0.1:8080/admin')).rejects.toThrow();
    await expect(assertDestinationAllowed('http://localhost:11434/api/tags')).rejects.toThrow();
    await expect(
      assertDestinationAllowed('http://169.254.169.254/latest/meta-data/'),
    ).rejects.toThrow();
    await expect(
      assertDestinationAllowed('https://user:pass@example.com/secret'),
    ).rejects.toThrow();
  });

  it('rejects DNS records pointing to private addresses and supports explicit private opt-in', async () => {
    await expect(
      assertDestinationAllowed('https://rebind.example.test/data', {
        lookupFn: async () => [{ address: '10.10.1.20', family: 4 }],
      }),
    ).rejects.toThrow();

    await expect(
      assertDestinationAllowed('http://127.0.0.1:8080/health', {
        allowPrivateNetwork: true,
      }),
    ).resolves.toBeInstanceOf(URL);
  });

  it('respects cancellation during fetchBounded', async () => {
    const cancellation = new CancellationSource();
    cancellation.cancel();
    const tool = new WebFetchTool(fakeFetch('hello', 200));
    const prepared = await tool.prepare(
      call('web_fetch', { url: 'https://example.com' }),
      'ws',
      new CancellationSource(),
    );
    if (prepared.status !== 'Ready') throw new Error('prepare failed');
    const result = await tool.execute(prepared.prepared, cancellation);
    expect(result.status).toBe('Cancelled');
    expect(result.error?.code).toBe('Cancelled');
  });
});

describe('P1-05 streaming byte cap and multibyte decoding', () => {
  it('reassembles multibyte UTF-8 across chunk boundaries within byte limit', async () => {
    const encoder = new TextEncoder();
    const fullBytes = encoder.encode('Zdravo čćžšđ 🌍 tekst');
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(fullBytes.subarray(0, 9));
        controller.enqueue(fullBytes.subarray(9, 14));
        controller.enqueue(fullBytes.subarray(14));
        controller.close();
      },
    });

    const res = await fetchBounded(
      {
        async fetch() {
          return { status: 200, contentType: 'text/plain', body: stream };
        },
      },
      'https://example.com/utf8',
      { maxBytes: 1024 },
      new CancellationSource(),
    );
    expect(res.body).toBe('Zdravo čćžšđ 🌍 tekst');
    expect(res.byteLength).toBe(fullBytes.byteLength);
  });

  it('aborts stream immediately when actual bytes exceed cap despite missing or lying Content-Length', async () => {
    const chunk = new Uint8Array(60);
    chunk.fill(65);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(chunk);
        controller.enqueue(chunk);
        controller.close();
      },
    });

    await expect(
      fetchBounded(
        {
          async fetch() {
            return {
              status: 200,
              contentType: 'text/plain',
              contentLength: 10,
              body: stream,
            };
          },
        },
        'https://example.com/oversized',
        { maxBytes: 80 },
        new CancellationSource(),
      ),
    ).rejects.toThrow(DownloadLimitError);
  });

  it('throws FetchTimeoutError when timeout elapses', async () => {
    await expect(
      fetchBounded(
        {
          async fetch(_url, signal) {
            return new Promise((_resolve, reject) => {
              signal.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')));
            });
          },
        },
        'https://example.com/slow',
        { timeoutMs: 20 },
        new CancellationSource(),
      ),
    ).rejects.toThrow(FetchTimeoutError);
  });
});
