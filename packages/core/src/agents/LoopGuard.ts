import type { JsonObject, JsonValue } from '../common/JsonValue.js';
import type { LoopStopReason } from './RunOutcome.js';

const DEFAULT_TOOL_ITERATIONS = 10;
const MAX_BOUNDED_ITERATIONS = 10;
const MAX_RECENT_SIGNATURES = 12;

export class LoopGuard {
  readonly maxToolAttempts: number;
  readonly maxModelRounds: number;
  private toolAttempts = 0;
  private malformedCount = 0;
  private stateVersion = 0;
  private lastSignature = '';
  private consecutiveIdentical = 0;
  private readonly recent: { signature: string; stateVersion: number }[] = [];

  constructor(requestedToolIterations: number) {
    const normalized = Number.isFinite(requestedToolIterations)
      ? Math.trunc(requestedToolIterations)
      : DEFAULT_TOOL_ITERATIONS;
    this.maxToolAttempts = Math.min(MAX_BOUNDED_ITERATIONS, Math.max(1, normalized));
    this.maxModelRounds = Math.max(this.maxToolAttempts + 2, 12);
  }

  canStartRound(round: number): boolean {
    return round < this.maxModelRounds;
  }

  consumeToolAttempt(): LoopStopReason | null {
    this.toolAttempts++;
    return this.toolAttempts > this.maxToolAttempts ? 'IterationLimit' : null;
  }

  recordWorkspaceMutation(): void {
    this.stateVersion++;
    this.malformedCount = 0;
    this.lastSignature = '';
    this.consecutiveIdentical = 0;
  }

  recordMalformedCall(): LoopStopReason | null {
    this.malformedCount++;
    this.lastSignature = '';
    this.consecutiveIdentical = 0;
    return this.malformedCount > 2 ? 'MalformedToolCall' : null;
  }

  clearMalformedCount(): void {
    this.malformedCount = 0;
  }

  resetRepeatTracking(): void {
    this.lastSignature = '';
    this.consecutiveIdentical = 0;
    this.recent.length = 0;
  }

  evaluateCall(toolName: string, args: JsonValue): 'Allow' | 'Suppress' | 'Stop' {
    const signature = `${toolName}:${canonicalize(args)}`;
    if (signature === this.lastSignature) {
      this.consecutiveIdentical++;
    } else {
      this.lastSignature = signature;
      this.consecutiveIdentical = 1;
    }

    const priorSameState = this.recent.filter(
      (entry) => entry.signature === signature && entry.stateVersion === this.stateVersion,
    ).length;

    this.recent.push({ signature, stateVersion: this.stateVersion });
    if (this.recent.length > MAX_RECENT_SIGNATURES) {
      this.recent.shift();
    }

    if (this.consecutiveIdentical >= 3) {
      return 'Stop';
    }
    if (this.consecutiveIdentical === 2) {
      return 'Suppress';
    }
    if (priorSameState >= 1) {
      return 'Stop';
    }
    return 'Allow';
  }
}

function canonicalize(value: JsonValue): string {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalize((value as JsonObject)[key] ?? null)}`)
      .join(',')}}`;
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalize).join(',')}]`;
  }
  return JSON.stringify(value);
}
