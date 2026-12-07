import type { AgentMode } from '../agents/AgentMode.js';
import type { AgentEventSink } from '../agents/AgentEventSink.js';
import type { CancellationToken } from '../common/CancellationToken.js';
import { HookPipeline } from '../hooks/HookPipeline.js';
import type { ApprovalPort } from '../permissions/ApprovalPort.js';
import { GuardrailEvaluator } from '../permissions/GuardrailEvaluator.js';
import { PermissionPolicy } from '../permissions/PermissionPolicy.js';
import { ToolInputValidator } from './ToolInputValidator.js';
import { ToolRegistry } from './ToolRegistry.js';
import type { ToolRuntime } from './ToolRuntime.js';
import type { ToolCall } from './ToolCall.js';
import type { ToolDefinition } from './ToolDefinition.js';
import type { ToolResult } from './ToolResult.js';
import type { TaskPhase } from '../agents/TaskPhase.js';

export class DefaultToolRuntime implements ToolRuntime {
  constructor(
    private readonly workspaceId: string,
    private readonly registry: ToolRegistry,
    private readonly approval: ApprovalPort,
    private readonly hooks: HookPipeline,
    private readonly guardrails: GuardrailEvaluator,
  ) {}

  definitions(mode: AgentMode): readonly ToolDefinition[] {
    return this.registry.definitions(mode);
  }

  async execute(
    call: ToolCall,
    mode: AgentMode,
    commandAllowlist: readonly string[],
    cancellation: CancellationToken,
    events: AgentEventSink,
    runId: string,
    phase?: TaskPhase,
  ): Promise<ToolResult> {
    const error = (status: ToolResult['status'], code: string, message: string): ToolResult => ({
      callId: call.id,
      toolName: call.name,
      status,
      output: '',
      error: { code, message, details: {} },
      omittedCharacters: 0,
      durationMs: 0,
    });

    let result: ToolResult;
    let executed = false;

    try {
      cancellation.throwIfCancellationRequested();

      const tool = this.registry.get(call.name);
      if (!tool) return error('Error', 'UnknownTool', `Unknown tool: ${call.name}`);

      const validation = new ToolInputValidator().validate(call, tool.definition);
      if (!validation.valid) return error('Error', validation.code, validation.message);

      events.emit({
        type: 'ToolRequested',
        call,
        sourceLabel:
          tool.definition.origin.kind === 'Mcp'
            ? `MCP ${tool.definition.origin.serverId}`
            : 'Built-in',
      });

      events.emit({ type: 'StateChanged', state: 'PreparingTool' });
      const preparation = await tool.prepare(call, this.workspaceId, cancellation);
      if (preparation.status === 'Error') {
        events.emit({ type: 'ToolCompleted', callId: call.id, result: preparation.result });
        return preparation.result;
      }

      const prepared = preparation.prepared;
      const risk = prepared.command?.risk ?? tool.definition.risk;
      const request = { mode, risk, prepared, commandAllowlist, ...(phase ? { phase } : {}) };

      // 1. Policy & initial guardrail evaluation BEFORE any pre-hooks
      events.emit({ type: 'StateChanged', state: 'EvaluatingPolicy' });
      const policy = new PermissionPolicy().evaluate(request);
      events.emit({ type: 'PolicyEvaluated', callId: call.id, risk, decision: policy });

      events.emit({ type: 'StateChanged', state: 'EvaluatingGuardrails' });
      const initialDecision = await this.guardrails.evaluate(request, policy, cancellation);
      events.emit({ type: 'GuardrailEvaluated', callId: call.id, decision: initialDecision });

      if (initialDecision.action === 'Block') {
        events.emit({ type: 'ToolBlocked', callId: call.id, reasons: initialDecision.reasons });
        result = error('Blocked', 'PolicyBlocked', initialDecision.reasons.join('; '));
        events.emit({ type: 'ToolCompleted', callId: call.id, result });
        return result;
      }

      // 2. Approval gate (if required) BEFORE pre-hooks
      let activeDecision = initialDecision;
      if (activeDecision.action === 'RequireApproval') {
        const approvalRequest = {
          approvalId: `${call.id}:${prepared.preparationKey}`,
          runId,
          call: prepared.call,
          risk,
          reasons: activeDecision.reasons,
          preview: prepared.preview,
          preparationKey: prepared.preparationKey,
        };
        events.emit({ type: 'StateChanged', state: 'AwaitingApproval' });
        events.emit({ type: 'ToolAwaitingApproval', request: approvalRequest });
        const response = await this.approval.request(approvalRequest, cancellation);
        if (
          response.decision !== 'AllowOnce' ||
          response.approvalId !== approvalRequest.approvalId ||
          response.preparationKey !== prepared.preparationKey
        ) {
          events.emit({ type: 'ToolDenied', callId: call.id });
          result = error('Denied', 'ApprovalRejected', 'Tool approval was rejected');
          events.emit({ type: 'ToolCompleted', callId: call.id, result });
          return result;
        }

        // 3. Re-evaluate guardrails & cancellation after approval, still BEFORE pre-hooks
        cancellation.throwIfCancellationRequested();
        events.emit({ type: 'StateChanged', state: 'EvaluatingGuardrails' });
        const finalDecision = await this.guardrails.evaluate(request, activeDecision, cancellation);
        events.emit({ type: 'GuardrailEvaluated', callId: call.id, decision: finalDecision });

        if (finalDecision.action === 'Block') {
          events.emit({ type: 'ToolBlocked', callId: call.id, reasons: finalDecision.reasons });
          result = error('Blocked', 'PolicyBlocked', finalDecision.reasons.join('; '));
          events.emit({ type: 'ToolCompleted', callId: call.id, result });
          return result;
        }
        activeDecision = finalDecision;
      }

      cancellation.throwIfCancellationRequested();

      // 4. Pre-hooks only run after authorization & approval, and never in Plan mode
      if (mode !== 'Plan') {
        events.emit({ type: 'StateChanged', state: 'RunningPreHooks' });
        const reports = await this.hooks.run(
          { event: 'BeforeToolExecution', prepared },
          cancellation,
          events,
        );
        const hookBlockReasons = reports
          .filter((report) => report.outcome !== 'Observed')
          .map((report) => `${report.hookId} (${report.outcome}): ${report.message}`);

        if (hookBlockReasons.length > 0) {
          events.emit({ type: 'ToolBlocked', callId: call.id, reasons: hookBlockReasons });
          result = error('Blocked', 'PreHookBlocked', hookBlockReasons.join('; '));
          events.emit({ type: 'ToolCompleted', callId: call.id, result });
          return result;
        }
      }

      cancellation.throwIfCancellationRequested();

      // 5. Execute the underlying tool
      executed = true;
      events.emit({ type: 'StateChanged', state: 'ExecutingTool' });
      events.emit({ type: 'ToolStarted', callId: call.id });
      try {
        result = await tool.execute(prepared, cancellation);
      } catch (failure) {
        result = error(
          cancellation.isCancellationRequested ? 'Cancelled' : 'Error',
          cancellation.isCancellationRequested ? 'Cancelled' : 'ToolExecutionFailed',
          failure instanceof Error ? failure.message : 'Tool failed',
        );
      }

      // 6. Post-hooks after execution (cannot undo completed tool effects)
      if (executed && mode !== 'Plan' && !cancellation.isCancellationRequested) {
        events.emit({ type: 'StateChanged', state: 'RunningPostHooks' });
        try {
          const postReports = await this.hooks.run(
            { event: 'AfterToolExecution', prepared, result },
            cancellation,
            events,
          );
          const postFailures = postReports.filter((report) => report.outcome !== 'Observed');
          if (postFailures.length > 0) {
            const detail = postFailures
              .map((report) => `${report.hookId} (${report.outcome}): ${report.message}`)
              .join('; ');
            events.emit({
              type: 'ErrorOccurred',
              code: 'AfterHookFailed',
              message: `Post-hook reported non-observed outcome after tool execution (cannot undo completed operation): ${detail}`,
              recoverable: true,
            });
          }
        } catch (hookFailure) {
          events.emit({
            type: 'ErrorOccurred',
            code: 'AfterHookFailed',
            message:
              hookFailure instanceof Error
                ? `Post-hook failed after execution (cannot undo completed operation): ${hookFailure.message}`
                : 'Post-hook failed after execution (cannot undo completed operation)',
            recoverable: true,
          });
        }
      }
    } catch (failure) {
      result = error(
        cancellation.isCancellationRequested ? 'Cancelled' : 'Error',
        cancellation.isCancellationRequested ? 'Cancelled' : 'ToolPipelineFailed',
        failure instanceof Error ? failure.message : 'Tool pipeline failed',
      );
    }

    events.emit({ type: 'ToolCompleted', callId: call.id, result });
    return result;
  }
}
