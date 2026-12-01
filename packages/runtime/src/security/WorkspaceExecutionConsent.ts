import { createHash } from 'node:crypto';
import type { CancellationToken } from '../../../core/src/common/CancellationToken.js';
import type { HookConfiguration } from '../../../core/src/hooks/HookConfiguration.js';
import type { McpConfiguration } from '../../../core/src/mcp/McpConfiguration.js';
import type { ExecutionConsentPrompt, ExecutionConsentRequest } from './ExecutionConsentPrompt.js';

export type { ExecutionConsentRequest };

export function fingerprintMcpServer(
  workspaceRoot: string,
  serverId: string,
  command: string,
  args: readonly string[],
  toolRisks: Record<string, string> | undefined,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        workspaceRoot,
        cwd: workspaceRoot,
        serverId,
        command,
        args,
        toolRisks: toolRisks ?? null,
      }),
    )
    .digest('hex');
}

export function fingerprintHook(
  workspaceRoot: string,
  event: 'BeforeToolExecution' | 'AfterToolExecution',
  id: string,
  command: string,
  args: readonly string[],
  timeoutMs: number,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        workspaceRoot,
        cwd: workspaceRoot,
        event,
        id,
        command,
        args,
        timeoutMs,
      }),
    )
    .digest('hex');
}

export class WorkspaceExecutionConsentStore {
  private readonly approved = new Set<string>();

  constructor(private readonly prompt?: ExecutionConsentPrompt) {}

  clear(): void {
    this.approved.clear();
  }

  async ensureApproved(
    workspaceRoot: string,
    mcp: McpConfiguration,
    hooks: HookConfiguration,
    cancellation: CancellationToken,
  ): Promise<{
    allowedMcp: McpConfiguration;
    hooksAllowed: boolean;
  }> {
    cancellation.throwIfCancellationRequested();

    const mcpEntries = Object.entries(mcp.servers).map(([id, server]) => ({
      id,
      command: server.command,
      args: [...server.args],
      cwd: workspaceRoot,
      signature: fingerprintMcpServer(
        workspaceRoot,
        id,
        server.command,
        server.args,
        server.toolRisks,
      ),
    }));

    const hookEntries = [
      ...hooks.BeforeToolExecution.map((h) => ({
        event: 'BeforeToolExecution' as const,
        id: h.id,
        command: h.command,
        args: [...h.args],
        cwd: workspaceRoot,
        timeoutMs: h.timeoutMs,
        signature: fingerprintHook(
          workspaceRoot,
          'BeforeToolExecution',
          h.id,
          h.command,
          h.args,
          h.timeoutMs,
        ),
      })),
      ...hooks.AfterToolExecution.map((h) => ({
        event: 'AfterToolExecution' as const,
        id: h.id,
        command: h.command,
        args: [...h.args],
        cwd: workspaceRoot,
        timeoutMs: h.timeoutMs,
        signature: fingerprintHook(
          workspaceRoot,
          'AfterToolExecution',
          h.id,
          h.command,
          h.args,
          h.timeoutMs,
        ),
      })),
    ];

    const unapprovedMcp = mcpEntries.filter((item) => !this.approved.has(item.signature));
    const unapprovedHooks = hookEntries.filter((item) => !this.approved.has(item.signature));

    if (unapprovedMcp.length > 0 || unapprovedHooks.length > 0) {
      const granted = this.prompt
        ? await this.prompt.request(
            {
              workspaceRoot,
              mcpServers: unapprovedMcp,
              hooks: unapprovedHooks,
            },
            cancellation,
          )
        : false;
      cancellation.throwIfCancellationRequested();

      if (granted) {
        for (const item of unapprovedMcp) this.approved.add(item.signature);
        for (const item of unapprovedHooks) this.approved.add(item.signature);
      }
    }

    const allowedServers: Record<string, (typeof mcp.servers)[string]> = {};
    for (const [id, server] of Object.entries(mcp.servers)) {
      const sig = fingerprintMcpServer(
        workspaceRoot,
        id,
        server.command,
        server.args,
        server.toolRisks,
      );
      if (this.approved.has(sig)) {
        allowedServers[id] = server;
      }
    }

    const hooksAllowed = hookEntries.every((item) => this.approved.has(item.signature));

    return {
      allowedMcp: { servers: allowedServers },
      hooksAllowed,
    };
  }
}
