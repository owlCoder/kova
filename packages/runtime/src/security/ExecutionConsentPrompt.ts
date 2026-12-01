import type { CancellationToken } from '../../../core/src/common/CancellationToken.js';

export interface ExecutionConsentMcpServer {
  readonly id: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly signature: string;
}

export interface ExecutionConsentHook {
  readonly event: 'BeforeToolExecution' | 'AfterToolExecution';
  readonly id: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly signature: string;
}

export interface ExecutionConsentRequest {
  readonly workspaceRoot: string;
  readonly mcpServers: readonly ExecutionConsentMcpServer[];
  readonly hooks: readonly ExecutionConsentHook[];
}

export interface ExecutionConsentPrompt {
  request(request: ExecutionConsentRequest, cancellation: CancellationToken): Promise<boolean>;
}
