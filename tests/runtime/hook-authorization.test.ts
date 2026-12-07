import { describe, expect, it, vi } from 'vitest';
import type { Hook } from '../../packages/core/src/hooks/Hook.js';
import { HookPipeline } from '../../packages/core/src/hooks/HookPipeline.js';
import { GuardrailEvaluator } from '../../packages/core/src/permissions/GuardrailEvaluator.js';
import type { RiskLevel } from '../../packages/core/src/permissions/RiskLevel.js';
import { DefaultToolRuntime } from '../../packages/core/src/tools/DefaultToolRuntime.js';
import type { PreparedToolCall } from '../../packages/core/src/tools/PreparedToolCall.js';
import type { Tool } from '../../packages/core/src/tools/Tool.js';
import { ToolRegistry } from '../../packages/core/src/tools/ToolRegistry.js';
import { CommandHook } from '../../packages/runtime/src/adapters/CommandHook.js';
import { CancellationSource, EventLog } from './helpers.js';
import type { HookReport } from '../../packages/core/src/hooks/HookReport.js';

function makePrepared(risk: RiskLevel, preparationKey = 'prep-1'): PreparedToolCall {
  return {
    call: { id: 'call-1', name: 'sample_tool', arguments: {} },
    definition: {
      name: 'sample_tool',
      description: 'sample',
      inputSchema: { type: 'object' },
      risk,
      origin: { kind: 'BuiltIn' },
    },
    workspaceId: '/workspace',
    paths: [],
    command: null,
    preview: null,
    preparationKey,
  };
}

function makeTool(snapshot: PreparedToolCall, eventsOrder: string[]): Tool {
  return {
    definition: snapshot.definition,
    prepare: async () => ({ status: 'Ready', prepared: snapshot }),
    execute: vi.fn(async () => {
      eventsOrder.push('tool');
      return {
        callId: snapshot.call.id,
        toolName: snapshot.call.name,
        status: 'Success' as const,
        output: 'ok',
        error: null,
        omittedCharacters: 0,
        durationMs: 1,
      };
    }),
  };
}

describe('P1-03 hook authorization, ordering, and fail-closed lifecycle', () => {
  it('runs pre-hooks only after approval and final guardrail check, in exact order', async () => {
    const order: string[] = [];
    const snapshot = makePrepared('WorkspaceWrite');
    const registry = new ToolRegistry();
    const tool = makeTool(snapshot, order);
    registry.register(tool);

    const preHook: Hook = {
      id: 'pre-1',
      run: vi.fn(async (): Promise<HookReport> => {
        order.push('pre');
        return {
          hookId: 'pre-1',
          event: 'BeforeToolExecution',
          outcome: 'Observed',
          message: 'ok',
          command: 'node',
          args: [],
          durationMs: 1,
        };
      }),
    };
    const postHook: Hook = {
      id: 'post-1',
      run: vi.fn(async (): Promise<HookReport> => {
        order.push('post');
        return {
          hookId: 'post-1',
          event: 'AfterToolExecution',
          outcome: 'Observed',
          message: 'ok',
          command: 'node',
          args: [],
          durationMs: 1,
        };
      }),
    };

    const approval = {
      request: vi.fn(async (req) => {
        order.push('approval');
        return {
          approvalId: req.approvalId,
          preparationKey: req.preparationKey,
          decision: 'AllowOnce' as const,
        };
      }),
    };

    const runtime = new DefaultToolRuntime(
      '/workspace',
      registry,
      approval,
      new HookPipeline([preHook], [postHook]),
      new GuardrailEvaluator([]),
    );

    const result = await runtime.execute(
      snapshot.call,
      'Manual',
      [],
      new CancellationSource(),
      new EventLog(),
      'run-1',
    );

    expect(result.status).toBe('Success');
    expect(order).toEqual(['approval', 'pre', 'tool', 'post']);
    expect(approval.request).toHaveBeenCalledTimes(1);
    expect(preHook.run).toHaveBeenCalledTimes(1);
    expect(tool.execute).toHaveBeenCalledTimes(1);
    expect(postHook.run).toHaveBeenCalledTimes(1);
  });

  it('never invokes pre-hooks or post-hooks when blocked, denied, stale, cancelled, or in Plan mode', async () => {
    const preHook: Hook = {
      id: 'pre',
      run: vi.fn(async () => {
        throw new Error('must not run');
      }),
    };
    const postHook: Hook = {
      id: 'post',
      run: vi.fn(async () => {
        throw new Error('must not run');
      }),
    };

    // 1. Policy blocked (Destructive)
    {
      const snapshot = makePrepared('Destructive');
      const registry = new ToolRegistry();
      const tool = makeTool(snapshot, []);
      registry.register(tool);
      const runtime = new DefaultToolRuntime(
        '/workspace',
        registry,
        { request: vi.fn() },
        new HookPipeline([preHook], [postHook]),
        new GuardrailEvaluator([]),
      );
      const res = await runtime.execute(
        snapshot.call,
        'Auto',
        [],
        new CancellationSource(),
        new EventLog(),
        'r1',
      );
      expect(res.status).toBe('Blocked');
      expect(tool.execute).not.toHaveBeenCalled();
    }

    // 2. User denied approval
    {
      const snapshot = makePrepared('WorkspaceWrite');
      const registry = new ToolRegistry();
      const tool = makeTool(snapshot, []);
      registry.register(tool);
      const runtime = new DefaultToolRuntime(
        '/workspace',
        registry,
        {
          request: async (req) => ({
            approvalId: req.approvalId,
            preparationKey: req.preparationKey,
            decision: 'Reject',
          }),
        },
        new HookPipeline([preHook], [postHook]),
        new GuardrailEvaluator([]),
      );
      const res = await runtime.execute(
        snapshot.call,
        'Manual',
        [],
        new CancellationSource(),
        new EventLog(),
        'r2',
      );
      expect(res.status).toBe('Denied');
      expect(tool.execute).not.toHaveBeenCalled();
    }

    // 3. Stale approval (mismatched preparationKey)
    {
      const snapshot = makePrepared('WorkspaceWrite', 'prep-new');
      const registry = new ToolRegistry();
      const tool = makeTool(snapshot, []);
      registry.register(tool);
      const runtime = new DefaultToolRuntime(
        '/workspace',
        registry,
        {
          request: async (req) => ({
            approvalId: req.approvalId,
            preparationKey: 'prep-stale',
            decision: 'AllowOnce',
          }),
        },
        new HookPipeline([preHook], [postHook]),
        new GuardrailEvaluator([]),
      );
      const res = await runtime.execute(
        snapshot.call,
        'Manual',
        [],
        new CancellationSource(),
        new EventLog(),
        'r3',
      );
      expect(res.status).toBe('Denied');
      expect(tool.execute).not.toHaveBeenCalled();
    }

    // 4. Plan mode (even for ReadOnly tool, native hooks do not run)
    {
      const snapshot = makePrepared('ReadOnly');
      const registry = new ToolRegistry();
      const tool = makeTool(snapshot, []);
      registry.register(tool);
      const runtime = new DefaultToolRuntime(
        '/workspace',
        registry,
        { request: vi.fn() },
        new HookPipeline([preHook], [postHook]),
        new GuardrailEvaluator([]),
      );
      const res = await runtime.execute(
        snapshot.call,
        'Plan',
        [],
        new CancellationSource(),
        new EventLog(),
        'r4',
      );
      expect(res.status).toBe('Success');
      expect(tool.execute).toHaveBeenCalledTimes(1);
    }

    // 5. Cancelled before execution
    {
      const snapshot = makePrepared('ReadOnly');
      const registry = new ToolRegistry();
      const tool = makeTool(snapshot, []);
      registry.register(tool);
      const cancel = new CancellationSource();
      cancel.cancel();
      const runtime = new DefaultToolRuntime(
        '/workspace',
        registry,
        { request: vi.fn() },
        new HookPipeline([preHook], [postHook]),
        new GuardrailEvaluator([]),
      );
      const res = await runtime.execute(snapshot.call, 'Auto', [], cancel, new EventLog(), 'r5');
      expect(res.status).toBe('Cancelled');
      expect(tool.execute).not.toHaveBeenCalled();
    }

    expect(preHook.run).not.toHaveBeenCalled();
    expect(postHook.run).not.toHaveBeenCalled();
  });

  it('prevents tool execution on pre-hook veto and reports post-hook failures explicitly', async () => {
    const snapshot = makePrepared('ReadOnly');

    // Pre-hook veto stops tool
    {
      const registry = new ToolRegistry();
      const tool = makeTool(snapshot, []);
      registry.register(tool);
      const vetoHook: Hook = {
        id: 'veto-hook',
        run: async () => ({
          hookId: 'veto-hook',
          event: 'BeforeToolExecution',
          outcome: 'Vetoed',
          message: 'Blocked by policy hook',
          command: 'node',
          args: [],
          durationMs: 1,
        }),
      };
      const runtime = new DefaultToolRuntime(
        '/workspace',
        registry,
        { request: vi.fn() },
        new HookPipeline([vetoHook]),
        new GuardrailEvaluator([]),
      );
      const res = await runtime.execute(
        snapshot.call,
        'Auto',
        [],
        new CancellationSource(),
        new EventLog(),
        'r6',
      );
      expect(res.status).toBe('Blocked');
      expect(res.error?.code).toBe('PreHookBlocked');
      expect(tool.execute).not.toHaveBeenCalled();
    }

    // Post-hook failure preserves tool output and emits ErrorOccurred
    {
      const registry = new ToolRegistry();
      const tool = makeTool(snapshot, []);
      registry.register(tool);
      const failingPost: Hook = {
        id: 'post-fail',
        run: async () => ({
          hookId: 'post-fail',
          event: 'AfterToolExecution',
          outcome: 'Failed',
          message: 'Post-hook exited 1',
          command: 'node',
          args: [],
          durationMs: 1,
        }),
      };
      const log = new EventLog();
      const runtime = new DefaultToolRuntime(
        '/workspace',
        registry,
        { request: vi.fn() },
        new HookPipeline([], [failingPost]),
        new GuardrailEvaluator([]),
      );
      const res = await runtime.execute(
        snapshot.call,
        'Auto',
        [],
        new CancellationSource(),
        log,
        'r7',
      );
      expect(res.status).toBe('Success');
      expect(log.events).toContainEqual(
        expect.objectContaining({
          type: 'ErrorOccurred',
          code: 'AfterHookFailed',
        }),
      );
    }
  });

  it('CommandHook executes with shell: false and fails closed on timeout or cancellation', async () => {
    let capturedShell: boolean | undefined;
    const hook = new CommandHook(
      { id: 'cmd-hook', command: 'node', args: ['hook.js'], timeoutMs: 1000 },
      {
        run: async (req) => {
          capturedShell = req.shell;
          return {
            exitCode: 0,
            stdout: '{"decision":"continue"}',
            stderr: '',
            omittedCharacters: 0,
            cancelled: false,
            timedOut: true,
          };
        },
      },
      '/workspace',
    );

    const report = await hook.run(
      { event: 'BeforeToolExecution', prepared: makePrepared('ReadOnly') },
      new CancellationSource(),
    );
    expect(capturedShell).toBe(false);
    expect(report.outcome).toBe('Failed');
    expect(report.message).toContain('timed out');
  });
});
