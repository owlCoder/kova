import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NodeProcessRunner } from '../../packages/runtime/src/adapters/NodeProcessRunner.js';
import { CancellationSource } from './helpers.js';

const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe('bounded live output and termination (P2-10)', () => {
  let root: string;
  let runner: NodeProcessRunner;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'kova-live-'));
    runner = new NodeProcessRunner(root);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('bounds live volume, chunk size, and event count for high-volume stdout/stderr', async () => {
    const chunks: string[] = [];
    const result = await runner.run(
      {
        workspaceId: root,
        command: process.execPath,
        args: [
          '-e',
          "for (let i = 0; i < 1500; i++) { process.stdout.write('x'.repeat(1000)); process.stderr.write('e'.repeat(1000)); }",
        ],
        timeoutMs: 10000,
        maxOutputCharacters: 30000,
        onOutput: (chunk) => chunks.push(chunk),
      },
      new CancellationSource(),
    );

    const live = chunks.join('');
    expect(result.stdout.length + result.stderr.length).toBeLessThanOrEqual(30000);
    expect(result.omittedCharacters).toBeGreaterThan(2_900_000);
    expect(live.length).toBeLessThanOrEqual(30000 + 120);
    expect(chunks.every((chunk) => chunk.length <= 4100)).toBe(true);
    expect(chunks.length).toBeLessThan(80);
    expect(live).toContain('[live output truncated');
  });

  it('preserves multi-byte Unicode characters without splitting surrogate pairs', async () => {
    const chunks: string[] = [];
    const result = await runner.run(
      {
        workspaceId: root,
        command: process.execPath,
        args: ['-e', "process.stdout.write('😀'.repeat(20000))"],
        timeoutMs: 10000,
        maxOutputCharacters: 30000,
        onOutput: (chunk) => chunks.push(chunk),
      },
      new CancellationSource(),
    );

    expect(loneSurrogate.test(result.stdout)).toBe(false);
    expect(chunks.some((chunk) => loneSurrogate.test(chunk))).toBe(false);
  });

  it('cancels a high-volume writer promptly', async () => {
    const cancellation = new CancellationSource();
    const started = Date.now();
    const pending = runner.run(
      {
        workspaceId: root,
        command: process.execPath,
        args: ['-e', "setInterval(() => process.stdout.write('x'.repeat(2000)), 5)"],
        timeoutMs: 15000,
        maxOutputCharacters: 30000,
      },
      cancellation,
    );

    setTimeout(() => cancellation.cancel(), 150);
    const result = await pending;
    expect(result.cancelled).toBe(true);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('times out a stalled process cleanly', async () => {
    const result = await runner.run(
      {
        workspaceId: root,
        command: process.execPath,
        args: ['-e', 'setInterval(() => {}, 1000)'],
        timeoutMs: 120,
        maxOutputCharacters: 1000,
      },
      new CancellationSource(),
    );

    expect(result.timedOut).toBe(true);
    expect(result.cancelled).toBe(false);
  });
});
