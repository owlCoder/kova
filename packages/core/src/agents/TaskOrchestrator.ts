import { canTransitionTaskPhase, type TaskPhase } from './TaskPhase.js';

export interface PhaseCheckpoint {
  readonly phase: TaskPhase;
  readonly recordedAt: string;
  readonly gitSha: string | null;
  readonly files: readonly string[];
  readonly note?: string;
}

export interface TaskOrchestrationState {
  readonly taskId: string;
  readonly currentPhase: TaskPhase;
  readonly completedPhases: readonly TaskPhase[];
  readonly checkpoints: readonly PhaseCheckpoint[];
  readonly interrupted: boolean;
}

export class TaskOrchestrator {
  private state: TaskOrchestrationState;

  constructor(taskId: string, initial?: TaskOrchestrationState) {
    this.state = initial ?? {
      taskId,
      currentPhase: 'Analysis',
      completedPhases: [],
      checkpoints: [],
      interrupted: false,
    };
  }

  snapshot(): TaskOrchestrationState {
    return this.state;
  }

  transitionTo(next: TaskPhase): TaskOrchestrationState {
    if (!canTransitionTaskPhase(this.state.currentPhase, next)) {
      throw new Error(`Cannot transition from phase "${this.state.currentPhase}" to "${next}".`);
    }
    const completed = this.state.completedPhases.includes(this.state.currentPhase)
      ? this.state.completedPhases
      : [...this.state.completedPhases, this.state.currentPhase];
    this.state = {
      ...this.state,
      currentPhase: next,
      completedPhases: completed,
      interrupted: false,
    };
    return this.state;
  }

  recordCheckpoint(
    checkpoint: Omit<PhaseCheckpoint, 'phase' | 'recordedAt'>,
  ): TaskOrchestrationState {
    const entry: PhaseCheckpoint = {
      phase: this.state.currentPhase,
      recordedAt: new Date().toISOString(),
      gitSha: checkpoint.gitSha,
      files: [...checkpoint.files],
      ...(checkpoint.note ? { note: checkpoint.note } : {}),
    };
    this.state = {
      ...this.state,
      checkpoints: [...this.state.checkpoints, entry],
    };
    return this.state;
  }

  markInterrupted(): TaskOrchestrationState {
    this.state = { ...this.state, interrupted: true };
    return this.state;
  }

  resume(): TaskOrchestrationState {
    this.state = { ...this.state, interrupted: false };
    return this.state;
  }

  rollbackTo(phase: TaskPhase): PhaseCheckpoint {
    const index = [...this.state.checkpoints].map((item) => item.phase).lastIndexOf(phase);
    if (index === -1) {
      throw new Error(`No checkpoint recorded for phase "${phase}".`);
    }
    const target = this.state.checkpoints[index]!;
    this.state = {
      ...this.state,
      currentPhase: phase,
      checkpoints: this.state.checkpoints.slice(0, index + 1),
      completedPhases: this.state.completedPhases.filter((item) => item !== phase),
      interrupted: false,
    };
    return target;
  }
}
