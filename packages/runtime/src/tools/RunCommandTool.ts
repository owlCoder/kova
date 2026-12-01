import { stat } from 'node:fs/promises';
import type { CancellationToken } from '../../../core/src/common/CancellationToken.js';
import type { CommandAssessment } from '../../../core/src/permissions/CommandAssessment.js';
import { CommandRiskClassifier } from '../../../core/src/permissions/CommandRiskClassifier.js';
import type { ProcessRunner } from '../../../core/src/processes/ProcessRunner.js';
import type { ToolCall } from '../../../core/src/tools/ToolCall.js';
import type { ToolDefinition } from '../../../core/src/tools/ToolDefinition.js';
import type { PreparedToolCall } from '../../../core/src/tools/PreparedToolCall.js';
import type { ToolPreparationResult } from '../../../core/src/tools/ToolPreparationResult.js';
import type { ToolResult } from '../../../core/src/tools/ToolResult.js';
import type { WorkspacePathGuard } from '../../../core/src/workspace/WorkspacePathGuard.js';
import type { AgentEventSink } from '../../../core/src/agents/AgentEventSink.js';
import { BuiltInTool } from './BuiltInTool.js';

export class RunCommandTool extends BuiltInTool {
  readonly definition: ToolDefinition = {
    name: 'run_command',
    description:
      'Execute a checked command in a workspace directory with timeout, bounded output and cancellation.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string' },
        working_directory: { type: 'string' },
        timeout_ms: { type: 'integer', minimum: 1, maximum: 120000 },
      },
      required: ['command'],
      additionalProperties: false,
    },
    risk: 'ProcessExecution',
    origin: { kind: 'BuiltIn' },
  };
  constructor(
    private readonly guard: WorkspacePathGuard,
    private readonly runner: ProcessRunner,
    private readonly events: AgentEventSink,
  ) {
    super();
  }
  private samePlan(approved: CommandAssessment, current: CommandAssessment): boolean {
    if (
      approved.originalCommand !== current.originalCommand ||
      approved.executionMode !== current.executionMode ||
      approved.executable !== current.executable ||
      approved.containsShellSyntax !== current.containsShellSyntax ||
      approved.allowlistKey !== current.allowlistKey ||
      approved.risk !== current.risk ||
      approved.args.length !== current.args.length
    ) {
      return false;
    }
    return approved.args.every((arg, index) => arg === current.args[index]);
  }
  protected async prepareCall(
    call: ToolCall,
    workspaceId: string,
    cancellation: CancellationToken,
  ): Promise<ToolPreparationResult> {
    const command = this.stringArgument(call, 'command');
    this.integerArgument(call, 'timeout_ms', 120000, 120000);
    const path = await this.guard.resolve(
      workspaceId,
      call.arguments.working_directory === undefined
        ? '.'
        : this.stringArgument(call, 'working_directory'),
      'Read',
      cancellation,
    );
    if (!(await stat(path.canonicalPath)).isDirectory())
      throw new Error('working_directory must be a directory');
    const assessment = new CommandRiskClassifier().assess(command, process.platform);
    if (assessment.executionMode === 'Invalid') {
      throw new Error(assessment.reasons[0] ?? 'Command cannot be parsed unambiguously or safely');
    }
    return this.ready(
      call,
      workspaceId,
      [{ access: 'Read', path }],
      { kind: 'Command', command, relativeWorkingDirectory: path.relativePath },
      assessment,
    );
  }
  protected async perform(
    prepared: PreparedToolCall,
    cancellation: CancellationToken,
  ): Promise<ToolResult> {
    const path = prepared.paths[0]?.path;
    if (!path) throw new Error('Missing command directory');
    const approvedPlan = prepared.command;
    if (!approvedPlan || approvedPlan.executionMode === 'Invalid') {
      return this.error(
        prepared.call,
        'InvalidCommandPlan',
        'Missing or invalid command execution plan',
      );
    }
    const reevaluated = new CommandRiskClassifier().assess(
      approvedPlan.originalCommand,
      process.platform,
    );
    if (!this.samePlan(approvedPlan, reevaluated) || reevaluated.executionMode === 'Invalid') {
      return this.error(
        prepared.call,
        'StaleCommandPlan',
        'Command execution plan changed or is no longer valid',
      );
    }
    const current = await this.guard.resolve(
      prepared.workspaceId,
      path.relativePath,
      'Read',
      cancellation,
    );
    if (current.canonicalPath !== path.canonicalPath)
      return this.error(prepared.call, 'StalePath', 'Working directory changed since preparation');
    if (!(await stat(current.canonicalPath)).isDirectory())
      return this.error(prepared.call, 'StalePath', 'Working directory is no longer a directory');

    const runRequest =
      approvedPlan.executionMode === 'Argv' && approvedPlan.executable
        ? {
            workspaceId: prepared.workspaceId,
            command: approvedPlan.executable,
            args: [...approvedPlan.args],
            shell: false,
            workingDirectory: current.canonicalPath,
            timeoutMs: this.integerArgument(prepared.call, 'timeout_ms', 120000, 120000),
            maxOutputCharacters: 30000,
            onOutput: (chunk: string) => {
              if (chunk)
                this.events.emit({
                  type: 'CommandOutput',
                  callId: prepared.call.id,
                  text: chunk.slice(0, 4000),
                });
            },
          }
        : {
            workspaceId: prepared.workspaceId,
            command: approvedPlan.originalCommand,
            args: [] as string[],
            shell: true,
            workingDirectory: current.canonicalPath,
            timeoutMs: this.integerArgument(prepared.call, 'timeout_ms', 120000, 120000),
            maxOutputCharacters: 30000,
            onOutput: (chunk: string) => {
              if (chunk)
                this.events.emit({
                  type: 'CommandOutput',
                  callId: prepared.call.id,
                  text: chunk.slice(0, 4000),
                });
            },
          };

    const result = await this.runner.run(runRequest, cancellation);
    const output = `${result.stdout}${result.stderr ? `\n${result.stderr}` : ''}${result.omittedCharacters ? `\n[output truncated: omitted ${result.omittedCharacters} characters]` : ''}`;
    const error = result.timedOut
      ? { code: 'CommandTimeout', message: 'Command timed out', details: {} }
      : result.cancelled
        ? { code: 'Cancelled', message: 'Command cancelled', details: {} }
        : result.exitCode !== 0
          ? {
              code: 'CommandFailed',
              message: `Command exited with code ${result.exitCode}`,
              details: { exitCode: result.exitCode },
            }
          : null;
    return {
      callId: prepared.call.id,
      toolName: prepared.call.name,
      status: result.cancelled ? 'Cancelled' : error ? 'Error' : 'Success',
      output,
      error,
      omittedCharacters: result.omittedCharacters,
      durationMs: 0,
    };
  }
}
