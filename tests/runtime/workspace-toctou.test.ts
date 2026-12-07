import { link, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NodeWorkspacePathGuard } from '../../packages/runtime/src/adapters/NodeWorkspacePathGuard.js';
import { NodeWorkspaceReader } from '../../packages/runtime/src/adapters/NodeWorkspaceReader.js';
import { NodeWorkspaceWriter } from '../../packages/runtime/src/adapters/NodeWorkspaceWriter.js';
import { ApplyPatchTool } from '../../packages/runtime/src/tools/ApplyPatchTool.js';
import { CancellationSource } from './helpers.js';

describe('workspace writer TOCTOU and boundary checks (P1/P2-12)', () => {
  let root: string;
  let guard: NodeWorkspacePathGuard;
  let reader: NodeWorkspaceReader;
  let writer: NodeWorkspaceWriter;
  const cancel = new CancellationSource();

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'kova-toctou-'));
    guard = new NodeWorkspacePathGuard(root);
    reader = new NodeWorkspaceReader(guard);
    writer = new NodeWorkspaceWriter(guard);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('returns StaleContent when the file changes after prepare and leaves no temp files', async () => {
    const filePath = join(root, 'note.txt');
    await writeFile(filePath, 'initial\n', 'utf8');

    const tool = new ApplyPatchTool(guard, reader, writer);
    const patch = [
      '--- a/note.txt',
      '+++ b/note.txt',
      '@@ -1,1 +1,1 @@',
      '-initial',
      '+updated',
    ].join('\n');

    const prepared = await tool.prepare(
      { id: 'c1', name: 'apply_patch', arguments: { patch } },
      root,
      cancel,
    );
    expect(prepared.status).toBe('Ready');
    if (prepared.status !== 'Ready') return;

    await writeFile(filePath, 'modified-externally\n', 'utf8');

    const result = await tool.execute(prepared.prepared, cancel);
    expect(result.status).toBe('Error');
    expect(result.error?.code).toBe('StaleContent');

    const entries = await readdir(root);
    expect(entries.some((name) => name.startsWith('.kova-') && name.endsWith('.tmp'))).toBe(false);
  });

  it('rejects overwriting a file with multiple hard links', async () => {
    const firstPath = join(root, 'linked-a.txt');
    const secondPath = join(root, 'linked-b.txt');
    await writeFile(firstPath, 'shared\n', 'utf8');
    await link(firstPath, secondPath);

    const resolved = await guard.resolve('ws', 'linked-a.txt', 'Write', cancel);
    await expect(
      writer.replace(resolved, 'new-content\n', resolved.exists ? 'stale-hash' : null, cancel),
    ).rejects.toThrow();

    const entries = await readdir(root);
    expect(entries.some((name) => name.startsWith('.kova-') && name.endsWith('.tmp'))).toBe(false);
  });
});
