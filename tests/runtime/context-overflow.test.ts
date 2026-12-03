import { describe, expect, it, vi } from 'vitest';
import { ChatAgent } from '../../packages/core/src/agents/ChatAgent.js';
import type { AgentRequest } from '../../packages/core/src/agents/AgentRequest.js';
import { InMemoryConversationRepository } from '../../packages/core/src/conversations/InMemoryConversationRepository.js';
import { TokenCounter } from '../../packages/core/src/context/TokenCounter.js';
import type { ChatEvent } from '../../packages/core/src/providers/ChatEvent.js';
import type { LlmProvider } from '../../packages/core/src/providers/LlmProvider.js';
import type { ToolDefinition } from '../../packages/core/src/tools/ToolDefinition.js';
import type { ToolRuntime } from '../../packages/core/src/tools/ToolRuntime.js';
import { CancellationSource, EventLog } from './helpers.js';

const baseRequest: AgentRequest = {
  runId: 'run-overflow',
  conversationId: 'chat-overflow',
  workspaceId: 'workspace',
  prompt: 'Inspect and update the project.',
  modelId: 'small-model',
  mode: 'Auto',
  activeSkillId: null,
  context: {
    maxTokens: 1024,
    reservedOutputTokens: 128,
    safetyMarginRatio: 0.1,
    maxToolOutputCharacters: 4000,
  },
  attachments: [],
  thinkingEnabled: false,
  keepAliveSeconds: 0,
  toolsEnabled: true,
  imagesSupported: true,
  maxToolIterations: 10,
  commandAllowlist: [],
  testCommand: '',
};

const oversizedTools: readonly ToolDefinition[] = Array.from({ length: 12 }, (_, idx) => ({
  name: `heavy_tool_${idx}`,
  description: 'A detailed tool description. '.repeat(40),
  inputSchema: {
    type: 'object',
    properties: {
      payload: { type: 'string', description: 'Large schema field. '.repeat(30) },
    },
    required: ['payload'],
    additionalProperties: false,
  },
  risk: 'ReadOnly' as const,
  origin: { kind: 'BuiltIn' as const },
}));

const textReplyProvider = (reply = 'Cannot perform tool actions without tools.'): LlmProvider => ({
  async *streamChat(): AsyncIterable<ChatEvent> {
    yield { type: 'TextDelta', text: reply };
    yield { type: 'Finished', reason: 'Complete', usage: null };
  },
});

const assertPaired = async (repository: InMemoryConversationRepository, conversationId: string) => {
  const conv = await repository.get(conversationId);
  if (!conv) return;
  const calls = conv.entries.flatMap((entry) =>
    entry.message.role === 'assistant' ? entry.message.toolCalls : [],
  );
  const results = conv.entries.flatMap((entry) =>
    entry.message.role === 'tool' ? [entry.message] : [],
  );
  for (const call of calls) {
    expect(results.filter((result) => result.callId === call.id)).toHaveLength(1);
  }
  for (const result of results) {
    expect(calls.filter((call) => call.id === result.callId)).toHaveLength(1);
  }
};

describe('context overflow handling (P2-11)', () => {
  it('explicitly notifies when tool definitions exceed budget instead of silently dropping tools', async () => {
    const repository = new InMemoryConversationRepository();
    const events = new EventLog();
    const execute = vi.fn();
    const runtime: ToolRuntime = {
      definitions: () => oversizedTools,
      execute,
    };

    const outcome = await new ChatAgent(
      textReplyProvider(),
      repository,
      new TokenCounter(),
      runtime,
    ).run(baseRequest, new CancellationSource(), events);

    expect(outcome.status).toBe('Completed');
    expect(execute).not.toHaveBeenCalled();
    expect(
      events.events.some(
        (ev) => ev.type === 'ErrorOccurred' && ev.code === 'ContextOverflowToolsDisabled',
      ),
    ).toBe(true);
    expect(
      events.events.some(
        (ev) =>
          ev.type === 'ContextUpdated' &&
          ev.usage.evictions.some(
            (item) => item.label === 'tool definitions' && item.action === 'Disabled',
          ),
      ),
    ).toBe(true);
    await assertPaired(repository, baseRequest.conversationId);
  });

  it('stops with ContextOverflow instead of failing with unhandled error when context cannot fit', async () => {
    const repository = new InMemoryConversationRepository();
    const events = new EventLog();
    const hugePrompt = 'Important constraint. '.repeat(2000);

    const outcome = await new ChatAgent(
      textReplyProvider(),
      repository,
      new TokenCounter(),
      null,
    ).run(
      {
        ...baseRequest,
        runId: 'run-hard-overflow',
        conversationId: 'chat-hard-overflow',
        prompt: hugePrompt,
        context: {
          maxTokens: 512,
          reservedOutputTokens: 128,
          safetyMarginRatio: 0.1,
          maxToolOutputCharacters: 1000,
        },
      },
      new CancellationSource(),
      events,
    );

    expect(outcome).toMatchObject({ status: 'Failed' });
    await assertPaired(repository, 'chat-hard-overflow');
  });

  it('compacts long conversations and handles missing vision capability without losing paired calls', async () => {
    const repository = new InMemoryConversationRepository();
    const events = new EventLog();
    await repository.save({
      id: 'chat-long',
      workspaceId: 'workspace',
      summary: null,
      entries: [
        {
          id: 'old-u-1',
          turnId: 'turn-1',
          stepId: 'step-1',
          message: { role: 'user', content: 'Old question '.repeat(120) },
          toolResultOrigin: null,
          omitted: false,
        },
        {
          id: 'old-a-1',
          turnId: 'turn-1',
          stepId: 'step-1',
          message: {
            role: 'assistant',
            content: 'Checking file',
            toolCalls: [{ id: 'c-1', name: 'heavy_tool_0', arguments: { payload: 'x' } }],
          },
          toolResultOrigin: null,
          omitted: false,
        },
        {
          id: 'old-t-1',
          turnId: 'turn-1',
          stepId: 'step-1',
          message: {
            role: 'tool',
            callId: 'c-1',
            toolName: 'heavy_tool_0',
            content: JSON.stringify({ status: 'Success', output: 'y'.repeat(1200) }),
          },
          toolResultOrigin: 'BuiltIn',
          omitted: false,
        },
      ],
    });

    const outcome = await new ChatAgent(
      textReplyProvider(),
      repository,
      new TokenCounter(),
      null,
    ).run(
      {
        ...baseRequest,
        runId: 'run-long',
        conversationId: 'chat-long',
        toolsEnabled: false,
        imagesSupported: false,
        attachments: [
          {
            id: 'att-1',
            label: 'diagram.png',
            source: 'ExplicitFile',
            content: 'fallback text',
            image: { mimeType: 'image/png', base64: 'aGVsbG8=' },
          },
        ],
        context: {
          maxTokens: 2048,
          reservedOutputTokens: 256,
          safetyMarginRatio: 0.1,
          maxToolOutputCharacters: 2000,
        },
      },
      new CancellationSource(),
      events,
    );

    expect(outcome.status).toBe('Completed');
    await assertPaired(repository, 'chat-long');
  });
});
