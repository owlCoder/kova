import type { RiskLevel } from '../permissions/RiskLevel.js';

export type TaskPhase = 'Analysis' | 'Planning' | 'Implementation' | 'Testing' | 'Review';

export const TASK_PHASES: readonly TaskPhase[] = [
  'Analysis',
  'Planning',
  'Implementation',
  'Testing',
  'Review',
];

const ALLOWED_TRANSITIONS: Readonly<Record<TaskPhase, readonly TaskPhase[]>> = {
  Analysis: ['Planning'],
  Planning: ['Implementation', 'Analysis'],
  Implementation: ['Testing', 'Planning'],
  Testing: ['Review', 'Implementation'],
  Review: ['Implementation'],
};

export function canTransitionTaskPhase(from: TaskPhase, to: TaskPhase): boolean {
  return from === to || ALLOWED_TRANSITIONS[from].includes(to);
}

export function isRiskAllowedInPhase(phase: TaskPhase, risk: RiskLevel): boolean {
  if (risk === 'Destructive') return false;
  if (risk === 'ReadOnly') return true;
  if (phase === 'Implementation') return risk === 'WorkspaceWrite' || risk === 'ProcessExecution';
  if (phase === 'Testing') return risk === 'ProcessExecution';
  return false;
}
