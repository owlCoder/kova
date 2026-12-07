import type { PermissionRequest } from './PermissionRequest.js';
import type { PolicyDecision } from './PolicyDecision.js';
import { CommandRiskClassifier } from './CommandRiskClassifier.js';
import { isRiskAllowedInPhase } from '../agents/TaskPhase.js';

export interface ProjectMutationAwareRequest extends PermissionRequest {
  readonly hasMutatedProjectInputs?: boolean;
}

export class PermissionPolicy {
  evaluate(request: ProjectMutationAwareRequest): PolicyDecision {
    if (request.risk === 'Destructive')
      return { action: 'Block', reasons: ['Destructive operations are blocked in every mode'] };
    if (request.prepared.command?.executionMode === 'Invalid')
      return {
        action: 'Block',
        reasons: ['Command syntax is ambiguous or unsupported and cannot be executed safely'],
      };
    if (request.mode === 'Plan' && request.risk !== 'ReadOnly')
      return { action: 'Block', reasons: ['Plan mode permits read-only operations'] };
    if (request.phase && !isRiskAllowedInPhase(request.phase, request.risk)) {
      return {
        action: 'Block',
        reasons: [`Phase "${request.phase}" does not permit ${request.risk} operations`],
      };
    }
    if (request.risk === 'ReadOnly') return { action: 'Allow', reasons: [] };
    if (request.mode === 'Manual')
      return {
        action: 'RequireApproval',
        reasons: ['Manual mode requires approval for state changes'],
      };
    if (request.risk === 'WorkspaceWrite') return { action: 'Allow', reasons: [] };
    if (request.mode === 'Auto' && request.hasMutatedProjectInputs) {
      return {
        action: 'RequireApproval',
        reasons: [
          'Project scripts, configuration, or dependencies changed; explicit approval is required before executing project commands',
        ],
      };
    }
    if (
      request.mode === 'Auto' &&
      request.prepared.command &&
      request.prepared.command.executionMode === 'Argv' &&
      new CommandRiskClassifier().matches(request.prepared.command, request.commandAllowlist)
    )
      return { action: 'Allow', reasons: [] };
    return {
      action: 'RequireApproval',
      reasons: [
        request.prepared.command?.executionMode === 'Shell'
          ? 'Shell expression requires explicit approval and cannot use the argv allowlist'
          : request.mode === 'Auto'
            ? 'Command is not on the exact command allowlist'
            : 'Process execution requires approval',
      ],
    };
  }
}
