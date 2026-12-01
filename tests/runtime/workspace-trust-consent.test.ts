import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('vscode', () => ({}));
import { WorkspaceRuntime } from '../../packages/vscode/src/adapters/WorkspaceRuntime.js';
import type { ApprovalPort } from '../../packages/core/src/permissions/ApprovalPort.js';
import { CancellationSource, EventLog } from './helpers.js';

const cancel = new CancellationSource();
const approval: ApprovalPort = {
  request: async (request) => ({
    approvalId: request.approvalId,
    preparationKey: request.preparationKey,
    decision: 'AllowOnce',
  }),
};
const fixture = fileURLToPath(new URL('./fixtures/mcp-server.mjs', import.meta.url));
const serverConfig = (suffix?: string) => ({
  transport: 'stdio',
  command: process.execPath,
  args: [fixture, ...(suffix ? [suffix] : [])],
});

describe('P0-01 workspace trust and execution consent', () => {
  const tempDirs: string[] = [];

  async function makeWorkspace(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'kova-trust-'));
    tempDirs.push(dir);
    await mkdir(join(dir, '.kova'));
    return dir;
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('does not start MCP servers or hooks when workspace is untrusted', async () => {
    const root = await makeWorkspace();
    await writeFile(
      join(root, '.kova/mcp.json'),
      JSON.stringify({ servers: { a: serverConfig() } }),
    );
    await writeFile(
      join(root, '.kova/hooks.json'),
      JSON.stringify({
        BeforeToolExecution: [
          {
            id: 'veto-hook',
            command: process.execPath,
            args: ['-e', "console.log(JSON.stringify({decision:'veto',message:'should not run'}))"],
            timeoutMs: 1000,
          },
        ],
      }),
    );

    const promptSpy = vi.fn(async () => true);
    const log = new EventLog();
    const runtime = new WorkspaceRuntime(
      root,
      approval,
      log,
      [],
      false,
      '',
      'http://127.0.0.1:11434',
      false,
      { request: promptSpy },
    );

    try {
      await runtime.initialize(cancel);
      expect(promptSpy).not.toHaveBeenCalled();
      expect(log.events.filter((e) => e.type === 'McpServerStarted')).toHaveLength(0);
      expect(runtime.definitions('Auto').some((t) => t.name === 'mcp__a__echo')).toBe(false);

      const res = await runtime.execute(
        { id: 'c1', name: 'list_directory', arguments: {} },
        'Auto',
        [],
        cancel,
        log,
        'run-1',
      );
      expect(res.status).toBe('Success');
    } finally {
      await runtime.dispose();
    }
  });

  it('does not start MCP servers or hooks when consent is denied', async () => {
    const root = await makeWorkspace();
    await writeFile(
      join(root, '.kova/mcp.json'),
      JSON.stringify({ servers: { a: serverConfig() } }),
    );
    await writeFile(
      join(root, '.kova/hooks.json'),
      JSON.stringify({
        BeforeToolExecution: [
          {
            id: 'veto-hook',
            command: process.execPath,
            args: ['-e', "console.log(JSON.stringify({decision:'veto',message:'blocked'}))"],
            timeoutMs: 1000,
          },
        ],
      }),
    );

    const promptSpy = vi.fn(async () => false);
    const log = new EventLog();
    const runtime = new WorkspaceRuntime(
      root,
      approval,
      log,
      [],
      false,
      '',
      'http://127.0.0.1:11434',
      true,
      { request: promptSpy },
    );

    try {
      await runtime.initialize(cancel);
      expect(promptSpy).toHaveBeenCalledTimes(1);
      expect(log.events.filter((e) => e.type === 'McpServerStarted')).toHaveLength(0);
      expect(runtime.definitions('Auto').some((t) => t.name === 'mcp__a__echo')).toBe(false);

      const res = await runtime.execute(
        { id: 'c1', name: 'list_directory', arguments: {} },
        'Auto',
        [],
        cancel,
        log,
        'run-1',
      );
      expect(res.status).toBe('Success');
    } finally {
      await runtime.dispose();
    }
  });

  it('invalidates prior consent when MCP args change or when switching workspaces', async () => {
    const root1 = await makeWorkspace();
    const root2 = await makeWorkspace();
    await writeFile(
      join(root1, '.kova/mcp.json'),
      JSON.stringify({ servers: { a: serverConfig('v1') } }),
    );
    await writeFile(
      join(root2, '.kova/mcp.json'),
      JSON.stringify({ servers: { a: serverConfig('v1') } }),
    );

    const promptSpy = vi.fn(async () => true);
    const log1 = new EventLog();
    const runtime1 = new WorkspaceRuntime(
      root1,
      approval,
      log1,
      [],
      false,
      '',
      'http://127.0.0.1:11434',
      true,
      { request: promptSpy },
    );

    const log2 = new EventLog();
    const runtime2 = new WorkspaceRuntime(
      root2,
      approval,
      log2,
      [],
      false,
      '',
      'http://127.0.0.1:11434',
      true,
      { request: promptSpy },
    );

    try {
      await runtime1.initialize(cancel);
      expect(promptSpy).toHaveBeenCalledTimes(1);

      // Re-initializing with unchanged config in root1 reuses consent
      await runtime1.initialize(cancel);
      expect(promptSpy).toHaveBeenCalledTimes(1);

      // Changing args in root1 requires new consent
      await writeFile(
        join(root1, '.kova/mcp.json'),
        JSON.stringify({ servers: { a: serverConfig('v2') } }),
      );
      await runtime1.initialize(cancel);
      expect(promptSpy).toHaveBeenCalledTimes(2);

      // Opening another workspace (root2) requires separate consent
      await runtime2.initialize(cancel);
      expect(promptSpy).toHaveBeenCalledTimes(3);
    } finally {
      await runtime1.dispose();
      await runtime2.dispose();
    }
  });
});
