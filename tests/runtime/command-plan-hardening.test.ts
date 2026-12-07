import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CommandRiskClassifier } from '../../packages/core/src/permissions/CommandRiskClassifier.js';
import { PermissionPolicy } from '../../packages/core/src/permissions/PermissionPolicy.js';
import type { PreparedToolCall } from '../../packages/core/src/tools/PreparedToolCall.js';
import type { ProcessRunner } from '../../packages/core/src/processes/ProcessRunner.js';
import { NodeWorkspacePathGuard } from '../../packages/runtime/src/adapters/NodeWorkspacePathGuard.js';
import { RunCommandTool } from '../../packages/runtime/src/tools/RunCommandTool.js';
import { CancellationSource } from './helpers.js';

function makePrepared(
  commandText: string,
  platform: 'win32' | 'linux' = 'linux',
): PreparedToolCall {
  const assessment = new CommandRiskClassifier().assess(commandText, platform);
  return {
    call: { id: 'c1', name: 'run_command', arguments: { command: commandText } },
    definition: {
      name: 'run_command',
      description: 'run',
      inputSchema: {},
      risk: 'ProcessExecution',
      origin: { kind: 'BuiltIn' },
    },
    workspaceId: 'ws',
    paths: [],
    command: assessment,
    preview: null,
    preparationKey: 'prep-1',
  };
}

describe('P0-02 command plan validation and execution alignment', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'kova-p02-'));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('classifies platform-specific syntax, shell expressions, and invalid inputs conservatively', () => {
    const classifier = new CommandRiskClassifier();

    const winEnv = classifier.assess('echo %PATH%', 'win32');
    expect(winEnv.executionMode).toBe('Shell');
    expect(winEnv.allowlistKey).toBeNull();

    const winBackslash = classifier.assess('node script.js sub\\dir', 'win32');
    expect(winBackslash.executionMode).toBe('Argv');
    expect(winBackslash.executable).toBe('node');
    expect(winBackslash.args).toEqual(['script.js', 'sub\\dir']);

    const unclosedQuote = classifier.assess('echo "unterminated', 'linux');
    expect(unclosedQuote.executionMode).toBe('Invalid');
    expect(unclosedQuote.allowlistKey).toBeNull();

    const bidiControl = classifier.assess('echo hello\u202e', 'linux');
    expect(bidiControl.executionMode).toBe('Invalid');
  });

  it('never inherits auto approval for shell expressions and blocks invalid command syntax', () => {
    const policy = new PermissionPolicy();
    const allowlist = ['git status'];

    const pipedPrepared = makePrepared('git status | cat', 'linux');
    const pipedDecision = policy.evaluate({
      mode: 'Auto',
      risk: 'ProcessExecution',
      prepared: pipedPrepared,
      commandAllowlist: allowlist,
    });
    expect(pipedDecision.action).toBe('RequireApproval');

    const invalidPrepared = makePrepared('echo "broken', 'linux');
    const invalidDecision = policy.evaluate({
      mode: 'Auto',
      risk: 'ProcessExecution',
      prepared: invalidPrepared,
      commandAllowlist: allowlist,
    });
    expect(invalidDecision.action).toBe('Block');
  });

  it('passes validated executable and exact argv with shell: false and rejects stale working directory', async () => {
    let capturedCommand: string | undefined;
    let capturedArgs: readonly string[] | undefined;
    let capturedShell: boolean | undefined;

    const fakeRunner: ProcessRunner = {
      run: async (request) => {
        capturedCommand = request.command;
        capturedArgs = request.args;
        capturedShell = request.shell;
        return {
          exitCode: 0,
          stdout: 'ok',
          stderr: '',
          omittedCharacters: 0,
          cancelled: false,
          timedOut: false,
        };
      },
    };

    const guard = new NodeWorkspacePathGuard(root);
    const tool = new RunCommandTool(guard, fakeRunner, { emit: () => {} });
    const execPath = process.execPath.replaceAll('\\', '/');
    const prepResult = await tool.prepare(
      {
        id: 'c-argv',
        name: 'run_command',
        arguments: { command: `"${execPath}" --version` },
      },
      root,
      new CancellationSource(),
    );
    expect(prepResult.status).toBe('Ready');
    if (prepResult.status !== 'Ready') throw new Error('Expected Ready');

    const execResult = await tool.execute(prepResult.prepared, new CancellationSource());
    expect(execResult.status).toBe('Success');
    expect(capturedCommand).toBe(execPath);
    expect(capturedArgs).toEqual(['--version']);
    expect(capturedShell).toBe(false);

    await mkdir(join(root, 'nested'));
    await mkdir(join(root, 'other'));
    const subPrep = await tool.prepare(
      {
        id: 'c-stale',
        name: 'run_command',
        arguments: { command: `"${execPath}" --version`, working_directory: 'nested' },
      },
      root,
      new CancellationSource(),
    );
    expect(subPrep.status).toBe('Ready');
    if (subPrep.status !== 'Ready') throw new Error('Expected Ready');

    await rm(join(root, 'nested'), { recursive: true, force: true });
    const { symlink } = await import('node:fs/promises');
    await symlink(join(root, 'other'), join(root, 'nested'), 'dir');

    const staleResult = await tool.execute(subPrep.prepared, new CancellationSource());
    expect(staleResult.status).toBe('Error');
    expect(staleResult.error?.code).toBe('StalePath');
  });
});
