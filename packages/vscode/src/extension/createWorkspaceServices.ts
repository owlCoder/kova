import * as vscode from 'vscode';
import type { AgentEventSink } from '../../../core/src/agents/AgentEventSink.js';
import type { CancellationToken } from '../../../core/src/common/CancellationToken.js';
import type { ApprovalPort } from '../../../core/src/permissions/ApprovalPort.js';
import { NodeProcessRunner } from '../../../runtime/src/adapters/NodeProcessRunner.js';
import { NodeWorkspacePathGuard } from '../../../runtime/src/adapters/NodeWorkspacePathGuard.js';
import { WorkspaceRuntime } from '../adapters/WorkspaceRuntime.js';
import { WorkspaceProjectInstructions } from '../../../runtime/src/adapters/WorkspaceProjectInstructions.js';
import { ErsGuardrailAdapter } from '../../../runtime/src/integrations/ErsGuardrailAdapter.js';
import { WorkspaceSkillRepository } from '../../../runtime/src/skills/WorkspaceSkillRepository.js';
import type { ExecutionConsentPrompt } from '../../../runtime/src/security/ExecutionConsentPrompt.js';

function createVsCodeConsentPrompt(): ExecutionConsentPrompt {
  return {
    async request(request) {
      const mcpSummary = request.mcpServers.map((server) =>
        `MCP [${server.id}]: ${server.command} ${server.args.join(' ')} (cwd: ${server.cwd})`.trim(),
      );
      const hookSummary = request.hooks.map((hook) =>
        `Hook (${hook.event}) [${hook.id}]: ${hook.command} ${hook.args.join(' ')} (cwd: ${hook.cwd}, timeout: ${hook.timeoutMs}ms)`.trim(),
      );
      const items = [...mcpSummary, ...hookSummary];
      const detail = items.length > 0 ? `\n\n${items.join('\n')}` : '';
      const choice = await vscode.window.showWarningMessage(
        `Allow project-configured MCP servers and hooks in workspace "${request.workspaceRoot}"?${detail}`,
        { modal: true },
        'Allow',
        'Deny',
      );
      return choice === 'Allow';
    },
  };
}

export async function createWorkspaceServices(
  root: string,
  approval: ApprovalPort,
  sink: AgentEventSink,
  cancellation: CancellationToken,
) {
  const workspaceTrusted = vscode.workspace.isTrusted;
  const project = vscode.workspace
    .getConfiguration('kova')
    .get<string>('ers.guardrailsProject', '');
  const guards =
    workspaceTrusted && project
      ? [
          new ErsGuardrailAdapter(
            root,
            (await new NodeWorkspacePathGuard(root).resolve(root, project, 'Read', cancellation))
              .canonicalPath,
            new NodeProcessRunner(root),
          ),
        ]
      : [];
  const config = vscode.workspace.getConfiguration('kova');
  const indexingEnabled = config.get<boolean>('indexing.enabled', false);
  const embeddingModel = config.get<string>('indexing.embeddingModel', 'nomic-embed-text').trim();
  const ollamaBaseUrl = config.get<string>('ollama.baseUrl', 'http://127.0.0.1:11434').trim();
  const consentPrompt = workspaceTrusted ? createVsCodeConsentPrompt() : undefined;

  return {
    runtime: new WorkspaceRuntime(
      root,
      approval,
      sink,
      guards,
      indexingEnabled,
      embeddingModel,
      ollamaBaseUrl,
      workspaceTrusted,
      consentPrompt,
    ),
    skills: new WorkspaceSkillRepository(root, (message) =>
      sink.emit({
        type: 'ErrorOccurred',
        code: 'InvalidSkill',
        message,
        recoverable: true,
      }),
    ),
    instructions: new WorkspaceProjectInstructions(root, (message) =>
      sink.emit({
        type: 'ErrorOccurred',
        code: 'ProjectRulesSkipped',
        message,
        recoverable: true,
      }),
    ),
  };
}
