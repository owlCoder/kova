import type { AgentEventSink } from '../../../core/src/agents/AgentEventSink.js';
import type { AgentMode } from '../../../core/src/agents/AgentMode.js';
import type { CancellationToken } from '../../../core/src/common/CancellationToken.js';
import { HookPipeline } from '../../../core/src/hooks/HookPipeline.js';
import type { Guardrail } from '../../../core/src/permissions/Guardrail.js';
import type { ApprovalPort } from '../../../core/src/permissions/ApprovalPort.js';
import { GuardrailEvaluator } from '../../../core/src/permissions/GuardrailEvaluator.js';
import { ProtectedPathGuardrail } from '../../../core/src/permissions/ProtectedPathGuardrail.js';
import { DefaultToolRuntime } from '../../../core/src/tools/DefaultToolRuntime.js';
import { ToolRegistry } from '../../../core/src/tools/ToolRegistry.js';
import type { ToolRuntime } from '../../../core/src/tools/ToolRuntime.js';
import type { ToolCall } from '../../../core/src/tools/ToolCall.js';
import type { ToolDefinition } from '../../../core/src/tools/ToolDefinition.js';
import type { ToolResult } from '../../../core/src/tools/ToolResult.js';
import { StdioMcpClient } from '../../../mcp/src/StdioMcpClient.js';
import { ApplyPatchTool } from '../tools/ApplyPatchTool.js';
import { EditFileTool } from '../tools/EditFileTool.js';
import { GetGitDiffTool } from '../tools/GetGitDiffTool.js';
import { ListDirectoryTool } from '../tools/ListDirectoryTool.js';
import { ReadFileTool } from '../tools/ReadFileTool.js';
import { RunCommandTool } from '../tools/RunCommandTool.js';
import { UpdateTodosTool } from '../tools/UpdateTodosTool.js';
import { SearchFilesTool } from '../tools/SearchFilesTool.js';
import { WebFetchTool } from '../tools/WebFetchTool.js';
import { WebSearchTool } from '../tools/WebSearchTool.js';
import { WriteFileTool } from '../tools/WriteFileTool.js';
import { CommandHook } from '../adapters/CommandHook.js';
import { NodeGitReader } from '../adapters/NodeGitReader.js';
import { NodeProcessRunner } from '../adapters/NodeProcessRunner.js';
import { NodeWorkspacePathGuard } from '../adapters/NodeWorkspacePathGuard.js';
import { NodeWorkspaceSearch } from '../adapters/NodeWorkspaceSearch.js';
import { NodeWorkspaceReader } from './NodeWorkspaceReader.js';
import { NodeWorkspaceWriter } from './NodeWorkspaceWriter.js';
import type { WorkspaceReader } from '../../../core/src/workspace/WorkspaceReader.js';
import type { WorkspaceWriter } from '../../../core/src/workspace/WorkspaceWriter.js';
import { WorkspaceConfigurationLoader } from '../adapters/WorkspaceConfigurationLoader.js';
import type { CodeIndex } from '../../../core/src/indexing/CodeIndex.js';
import { WorkspaceCodeIndex } from '../indexing/WorkspaceCodeIndex.js';
import { OllamaConnection } from '../../../ollama/src/OllamaConnection.js';
import { OllamaEmbeddingProvider } from '../../../ollama/src/OllamaEmbeddingProvider.js';
import { WorkspaceExecutionConsentStore } from '../security/WorkspaceExecutionConsent.js';
import type { ExecutionConsentPrompt } from '../../../runtime/src/security/ExecutionConsentPrompt.js';
import type { TaskPhase } from '../../../core/src/agents/TaskPhase.js';

export class NodeWorkspaceRuntime implements ToolRuntime {
  private readonly registry = new ToolRegistry();
  private readonly mcp = new StdioMcpClient();
  private readonly runner: NodeProcessRunner;
  private readonly loader: WorkspaceConfigurationLoader;
  private runtime: DefaultToolRuntime;
  private mcpHash: string | null = null;
  private hooksHash: string | null = null;
  private serverKeys: Readonly<Record<string, string>> = {};
  private mcpNames: readonly string[] = [];
  private executing = false;
  readonly index: CodeIndex | null;
  private readonly consent: WorkspaceExecutionConsentStore;
  private workspaceTrusted: boolean;
  constructor(
    private readonly root: string,
    private readonly approval: ApprovalPort,
    private readonly events: AgentEventSink,
    private readonly extraGuardrails: readonly Guardrail[] = [],
    io?: { reader: WorkspaceReader; writer: WorkspaceWriter },
    indexingEnabled = false,
    embeddingModel = '',
    ollamaBaseUrl = 'http://127.0.0.1:11434',
    workspaceTrusted = true,
    consentPrompt?: ExecutionConsentPrompt,
  ) {
    const guard = new NodeWorkspacePathGuard(root),
      reader = io?.reader ?? new NodeWorkspaceReader(guard),
      writer = io?.writer ?? new NodeWorkspaceWriter(guard);
    this.runner = new NodeProcessRunner(root);
    this.loader = new WorkspaceConfigurationLoader(root, guard);
    const embedder =
      indexingEnabled && embeddingModel
        ? new OllamaEmbeddingProvider(new OllamaConnection(ollamaBaseUrl), embeddingModel)
        : null;
    this.index = indexingEnabled ? new WorkspaceCodeIndex(root, embedder) : null;
    for (const tool of [
      new ReadFileTool(guard, reader),
      new ListDirectoryTool(guard, reader),
      new SearchFilesTool(new NodeWorkspaceSearch(guard)),
      new GetGitDiffTool(new NodeGitReader(this.runner, guard), guard),
      new WriteFileTool(guard, reader, writer),
      new EditFileTool(guard, reader, writer),
      new ApplyPatchTool(guard, reader, writer),
      new RunCommandTool(guard, this.runner, events),
      new UpdateTodosTool(events),
      new WebFetchTool(),
      new WebSearchTool(),
    ])
      this.registry.register(tool);
    this.runtime = this.compose(new HookPipeline());
    this.workspaceTrusted = workspaceTrusted;
    this.consent = new WorkspaceExecutionConsentStore(consentPrompt);
  }
  /** Called once while idle at each run start; never from inside a run or tool call. */
  async initialize(cancellation: CancellationToken): Promise<void> {
    if (this.executing) throw new Error('Cannot reload configuration during execution');
    try {
      const config = await this.loader.load(cancellation);
      const effectiveConfig = this.workspaceTrusted
        ? await this.consent.ensureApproved(this.root, config.mcp, config.hooks, cancellation)
        : { allowedMcp: { servers: {} }, hooksAllowed: false };
      const hooksChanged =
        this.hooksHash !==
        (effectiveConfig.hooksAllowed ? config.hooksHash : 'untrusted-or-denied');
      const keys = Object.fromEntries(
        Object.entries(effectiveConfig.allowedMcp.servers).map(([id, server]) => [
          id,
          JSON.stringify(server),
        ]),
      );
      const changedServers = [
        ...new Set([...Object.keys(this.serverKeys), ...Object.keys(keys)]),
      ].filter((id) => this.serverKeys[id] !== keys[id]);
      // The client reconciles only changed/removed/dead servers; unchanged sessions stay alive.
      const tools = await this.mcp.start(
        this.root,
        effectiveConfig.allowedMcp,
        this.events,
        cancellation,
      );
      for (const name of this.mcpNames) this.registry.unregister(name);
      for (const tool of tools) this.registry.register(tool);
      this.mcpNames = tools.map((tool) => tool.definition.name);
      if (hooksChanged) {
        this.runtime = this.compose(
          effectiveConfig.hooksAllowed
            ? new HookPipeline(
                config.hooks.BeforeToolExecution.map(
                  (hook) => new CommandHook(hook, this.runner, this.root),
                ),
                config.hooks.AfterToolExecution.map(
                  (hook) => new CommandHook(hook, this.runner, this.root),
                ),
              )
            : new HookPipeline(),
        );
      }
      if (config.mcpHash !== this.mcpHash || hooksChanged)
        this.events.emit({ type: 'ConfigurationReloaded', changedServers, hooksChanged });
      this.mcpHash = config.mcpHash;
      this.hooksHash = effectiveConfig.hooksAllowed ? config.hooksHash : 'untrusted-or-denied';
      this.serverKeys = keys;
      await this.index?.refresh(this.root, null, cancellation);
    } catch (failure) {
      cancellation.throwIfCancellationRequested();
      this.events.emit({
        type: 'ErrorOccurred',
        code: 'InvalidConfiguration',
        message: failure instanceof Error ? failure.message : 'Configuration could not be loaded',
        recoverable: true,
      });
      throw failure;
    }
  }
  definitions(mode: AgentMode): readonly ToolDefinition[] {
    return this.runtime.definitions(mode);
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
    if (this.executing) throw new Error('Tool execution is sequential');
    this.executing = true;
    try {
      const result = await this.runtime.execute(
        call,
        mode,
        commandAllowlist,
        cancellation,
        events,
        runId,
        phase,
      );
      if (call.name === 'write_file' || call.name === 'edit_file') {
        const rawPath =
          typeof call.arguments.path === 'string'
            ? call.arguments.path
            : typeof call.arguments.file_path === 'string'
              ? call.arguments.file_path
              : null;
        if (rawPath) {
          await this.index?.refresh(this.root, [rawPath], cancellation);
        }
      }
      return result;
    } finally {
      this.executing = false;
    }
  }
  async dispose(): Promise<void> {
    this.consent.clear();
    await this.mcp.stop();
  }
  private compose(hooks: HookPipeline): DefaultToolRuntime {
    return new DefaultToolRuntime(
      this.root,
      this.registry,
      this.approval,
      hooks,
      new GuardrailEvaluator([new ProtectedPathGuardrail(), ...this.extraGuardrails]),
    );
  }
}
