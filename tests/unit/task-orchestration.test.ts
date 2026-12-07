import { describe, expect, it, vi } from 'vitest';
import {
  canTransitionTaskPhase,
  isRiskAllowedInPhase,
} from '../../packages/core/src/agents/TaskPhase.js';
import { TaskOrchestrator } from '../../packages/core/src/agents/TaskOrchestrator.js';
import { PermissionPolicy } from '../../packages/core/src/permissions/PermissionPolicy.js';
import type { PreparedToolCall } from '../../packages/core/src/tools/PreparedToolCall.js';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DefaultToolRuntime } from '../../packages/core/src/tools/DefaultToolRuntime.js';
import { ToolRegistry } from '../../packages/core/src/tools/ToolRegistry.js';
import { HookPipeline } from '../../packages/core/src/hooks/HookPipeline.js';
import { GuardrailEvaluator } from '../../packages/core/src/permissions/GuardrailEvaluator.js';
import type { ApprovalPort } from '../../packages/core/src/permissions/ApprovalPort.js';
import type { Tool } from '../../packages/core/src/tools/Tool.js';
import { CancellationSource } from '../../packages/core/src/common/CancellationSource.js';

vi.mock('vscode', () => ({
  Uri: {
    file: (fsPath: string) => ({ fsPath }),
  },
  workspace: {
    fs: {
      delete: vi.fn().mockResolvedValue(undefined),
    },
  },
  window: {
    showWarningMessage: vi.fn().mockResolvedValue('Revert'),
  },
}));

function makePreparedCall(name = 'edit_file'): PreparedToolCall {
  return {
    call: { id: 'call-1', name, arguments: {} },
    definition: {
      name,
      description: 'test tool',
      inputSchema: { type: 'object' },
      risk: name === 'run_command' ? 'ProcessExecution' : 'WorkspaceWrite',
      origin: { kind: 'BuiltIn' },
    },
    workspaceId: '/tmp/workspace',
    paths: [],
    command: null,
    preview: null,
    preparationKey: 'prep-1',
  };
}

describe('Agent Task Orchestrator', () => {
  it('enforces phase permissions across Analysis, Planning, Implementation, Testing, and Review', () => {
    const policy = new PermissionPolicy();
    const writePrepared = makePreparedCall('edit_file');
    const cmdPrepared = makePreparedCall('run_command');

    for (const phase of ['Analysis', 'Planning', 'Review'] as const) {
      expect(isRiskAllowedInPhase(phase, 'ReadOnly')).toBe(true);
      expect(
        policy.evaluate({
          mode: 'Auto',
          risk: 'WorkspaceWrite',
          prepared: writePrepared,
          commandAllowlist: [],
          phase,
        }).action,
      ).toBe('Block');

      expect(
        policy.evaluate({
          mode: 'Auto',
          risk: 'ProcessExecution',
          prepared: cmdPrepared,
          commandAllowlist: ['npm test'],
          phase,
        }).action,
      ).toBe('Block');
    }

    expect(isRiskAllowedInPhase('Implementation', 'WorkspaceWrite')).toBe(true);
    expect(
      policy.evaluate({
        mode: 'Auto',
        risk: 'WorkspaceWrite',
        prepared: writePrepared,
        commandAllowlist: [],
        phase: 'Implementation',
      }).action,
    ).toBe('Allow');

    expect(isRiskAllowedInPhase('Testing', 'ProcessExecution')).toBe(true);
    expect(isRiskAllowedInPhase('Testing', 'WorkspaceWrite')).toBe(false);
    expect(
      policy.evaluate({
        mode: 'Auto',
        risk: 'WorkspaceWrite',
        prepared: writePrepared,
        commandAllowlist: [],
        phase: 'Testing',
      }).action,
    ).toBe('Block');
  });

  it('handles phase transitions, interruption, resume, and rollbackTo', () => {
    const orchestrator = new TaskOrchestrator('task-1');
    expect(orchestrator.snapshot().currentPhase).toBe('Analysis');
    expect(canTransitionTaskPhase('Analysis', 'Implementation')).toBe(false);

    orchestrator.transitionTo('Planning');
    orchestrator.recordCheckpoint({ gitSha: 'sha-plan', files: ['plan.md'], note: 'plan ready' });
    orchestrator.transitionTo('Implementation');
    orchestrator.recordCheckpoint({
      gitSha: 'sha-impl',
      files: ['src/app.ts'],
      note: 'impl done',
    });

    orchestrator.markInterrupted();
    expect(orchestrator.snapshot().interrupted).toBe(true);

    orchestrator.resume();
    expect(orchestrator.snapshot().interrupted).toBe(false);
    expect(orchestrator.snapshot().currentPhase).toBe('Implementation');

    const rolledBack = orchestrator.rollbackTo('Planning');
    expect(rolledBack.gitSha).toBe('sha-plan');
    expect(orchestrator.snapshot().currentPhase).toBe('Planning');
    expect(orchestrator.snapshot().checkpoints).toHaveLength(1);
  });

  it('records phase checkpoints, computes phase diff, and reverts to a phase', async () => {
    const { RunChangeTracker } = await import('../../packages/vscode/src/extension/runChanges.js');

    const gitStashCreate = vi.fn().mockResolvedValueOnce('sha-1').mockResolvedValueOnce('sha-2');
    const gitStashApply = vi.fn().mockResolvedValue(undefined);

    const tracker = new RunChangeTracker(() => '/tmp/workspace', {
      gitStashCreate,
      gitStashApply,
    });

    const sha1 = await tracker.recordPhaseCheckpoint('run-1', 'Planning');
    const sha2 = await tracker.recordPhaseCheckpoint('run-1', 'Implementation');

    expect(sha1).toBe('sha-1');
    expect(sha2).toBe('sha-2');
    expect(gitStashCreate).toHaveBeenCalledTimes(2);

    const confirm = vi.fn().mockResolvedValue(true);
    const message = await tracker.revertToPhase('run-1', 'Planning', confirm);

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(gitStashApply).toHaveBeenCalledWith('/tmp/workspace', 'sha-1', expect.anything());
    expect(message).toContain('Planning');
  });
  it('computes real git diff between phase checkpoints in a temporary repo', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kova-orch-diff-'));
    try {
      execFileSync('git', ['init'], { cwd: dir });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
      execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });

      const filePath = join(dir, 'notes.txt');
      writeFileSync(filePath, 'line 1\n', 'utf8');
      execFileSync('git', ['add', '.'], { cwd: dir });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });

      const { RunChangeTracker } =
        await import('../../packages/vscode/src/extension/runChanges.js');
      const tracker = new RunChangeTracker(() => dir);

      writeFileSync(filePath, 'line 1\nfrom planning\n', 'utf8');
      await tracker.recordPhaseCheckpoint('run-diff', 'Planning');

      writeFileSync(filePath, 'line 1\nfrom planning\nfrom implementation\n', 'utf8');
      execFileSync('git', ['add', '.'], { cwd: dir });
      execFileSync('git', ['commit', '-m', 'impl'], { cwd: dir });
      await tracker.recordPhaseCheckpoint('run-diff', 'Implementation');

      const diff = await tracker.diffBetweenPhases('run-diff', 'Planning', 'Implementation');
      expect(typeof diff).toBe('string');
      expect(diff.length).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('blocks disallowed tool actions in DefaultToolRuntime when phase restricts risk', async () => {
    const registry = new ToolRegistry();
    const executeSpy = vi.fn().mockResolvedValue({
      callId: 'call-write',
      toolName: 'write_file',
      status: 'Success',
      output: 'ok',
      omittedCharacters: 0,
      durationMs: 1,
    });

    const writeTool: Tool = {
      definition: {
        name: 'write_file',
        description: 'Write a file',
        inputSchema: {
          type: 'object',
          properties: { path: { type: 'string' }, content: { type: 'string' } },
          required: ['path', 'content'],
        },
        risk: 'WorkspaceWrite',
        origin: { kind: 'BuiltIn' },
      },
      prepare: async (call) => ({
        status: 'Ready',
        prepared: {
          call,
          definition: writeTool.definition,
          workspaceId: '/tmp/workspace',
          paths: [],
          command: null,
          preview: null,
          preparationKey: 'key-1',
        },
      }),
      execute: executeSpy,
    };

    registry.register(writeTool);

    const approval: ApprovalPort = {
      request: vi.fn().mockResolvedValue({
        approvalId: 'a-1',
        preparationKey: 'key-1',
        decision: 'AllowOnce',
      }),
    };

    const runtime = new DefaultToolRuntime(
      '/tmp/workspace',
      registry,
      approval,
      new HookPipeline(),
      new GuardrailEvaluator([]),
    );

    const events = { emit: vi.fn() };
    const cancellation = new CancellationSource();

    const res = await runtime.execute(
      { id: 'call-write', name: 'write_file', arguments: { path: 'a.ts', content: 'x' } },
      'Auto',
      [],
      cancellation,
      events,
      'run-phase-check',
      'Analysis',
    );

    expect(res.status).toBe('Blocked');
    expect(executeSpy).not.toHaveBeenCalled();
  });
});
