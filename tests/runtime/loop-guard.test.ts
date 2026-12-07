import { describe, expect, it, vi } from 'vitest';
import { ChatAgent } from '../../packages/core/src/agents/ChatAgent.js';
import type { AgentRequest } from '../../packages/core/src/agents/AgentRequest.js';
import { InMemoryConversationRepository } from '../../packages/core/src/conversations/InMemoryConversationRepository.js';
import { TokenCounter } from '../../packages/core/src/context/TokenCounter.js';
import type { LlmProvider } from '../../packages/core/src/providers/LlmProvider.js';
import type { ToolCallCandidate } from '../../packages/core/src/tools/ToolCallCandidate.js';
import type { ToolDefinition } from '../../packages/core/src/tools/ToolDefinition.js';
import type { ToolRuntime } from '../../packages/core/src/tools/ToolRuntime.js';
import { CancellationSource, EventLog } from './helpers.js';

const baseRequest: AgentRequest = {
  runId: 'run',
  conversationId: 'chat',
  workspaceId: 'workspace',
  prompt: 'Use tools.',
  modelId: 'fixture',
  mode: 'Auto',
  activeSkillId: null,
  context: {
    maxTokens: 32768,
    reservedOutputTokens: 1024,
    safetyMarginRatio: 0.1,
    maxToolOutputCharacters: 8000,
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

const readDefinition: ToolDefinition = {
  name: 'read_file',
  description: 'read',
  inputSchema: {
    type: 'object',
    properties: { path: { type: 'string' } },
    required: ['path'],
    additionalProperties: false,
  },
  risk: 'ReadOnly',
  origin: { kind: 'BuiltIn' },
};

const writeDefinition: ToolDefinition = {
  name: 'write_file',
  description: 'write',
  inputSchema: {
    type: 'object',
    properties: { path: { type: 'string' }, content: { type: 'string' } },
    required: ['path', 'content'],
    additionalProperties: false,
  },
  risk: 'WorkspaceWrite',
  origin: { kind: 'BuiltIn' },
};

const readCandidate = (path = 'a.txt'): ToolCallCandidate => ({
  id: 'call-id',
  name: 'read_file',
  arguments: { path },
});

const scriptedProvider = (rounds: readonly (readonly ToolCallCandidate[])[]): LlmProvider => {
  let index = 0;
  return {
    async *streamChat() {
      const calls = rounds[index++] ?? [];
      for (const call of calls) {
        yield { type: 'ToolCallReady', candidate: call };
      }
      yield {
        type: 'Finished',
        reason: calls.length > 0 ? 'ToolCalls' : 'Complete',
        usage: null,
      };
    },
  };
};

const okRuntime = (
  definitions: readonly ToolDefinition[] = [readDefinition, writeDefinition],
  executeImpl?: ToolRuntime['execute'],
): ToolRuntime => ({
  definitions: () => definitions,
  execute:
    executeImpl ??
    vi.fn(async (call) => ({
      callId: call.id,
      toolName: call.name,
      status: 'Success' as const,
      output: 'ok',
      error: null,
      omittedCharacters: 0,
      durationMs: 1,
    })),
});

const assertPaired = async (repository: InMemoryConversationRepository) => {
  const entries = (await repository.get('chat'))!.entries;
  const calls = entries.flatMap((entry) =>
    entry.message.role === 'assistant' ? entry.message.toolCalls : [],
  );
  const results = entries.flatMap((entry) =>
    entry.message.role === 'tool' ? [entry.message] : [],
  );
  expect(new Set(entries.map((entry) => entry.id)).size).toBe(entries.length);
  for (const call of calls) {
    expect(results.filter((result) => result.callId === call.id)).toHaveLength(1);
  }
  for (const result of results) {
    expect(calls.filter((call) => call.id === result.callId)).toHaveLength(1);
  }
};

describe('loop guard and bounded budgets (P2-09)', () => {
  it('allows repeating a read after a file write updates workspace state', async () => {
    const repository = new InMemoryConversationRepository();
    const execute = vi.fn(async (call) => ({
      callId: call.id,
      toolName: call.name,
      status: 'Success' as const,
      output: 'ok',
      error: null,
      omittedCharacters: 0,
      durationMs: 1,
    }));
    const rounds = [
      [readCandidate('a.txt')],
      [{ id: 'w1', name: 'write_file', arguments: { path: 'a.txt', content: 'updated' } }],
      [readCandidate('a.txt')],
    ];

    const outcome = await new ChatAgent(
      scriptedProvider(rounds),
      repository,
      new TokenCounter(),
      okRuntime([readDefinition, writeDefinition], execute),
    ).run(baseRequest, new CancellationSource(), new EventLog());

    expect(outcome.status).toBe('Completed');
    expect(execute).toHaveBeenCalledTimes(3);
    await assertPaired(repository);
  });

  it('includes automatic post-edit tests in the tool attempt budget', async () => {
    const repository = new InMemoryConversationRepository();
    const executed: string[] = [];

    const outcome = await new ChatAgent(
      scriptedProvider([
        [{ id: 'w1', name: 'write_file', arguments: { path: 'a.txt', content: 'x' } }],
      ]),
      repository,
      new TokenCounter(),
      okRuntime([readDefinition, writeDefinition], async (call) => {
        executed.push(call.name);
        return {
          callId: call.id,
          toolName: call.name,
          status: 'Success' as const,
          output: 'ok',
          error: null,
          omittedCharacters: 0,
          durationMs: 1,
        };
      }),
    ).run(
      { ...baseRequest, maxToolIterations: 1, testCommand: 'npm test' },
      new CancellationSource(),
      new EventLog(),
    );

    expect(outcome).toMatchObject({ status: 'Stopped', reason: 'IterationLimit' });
    expect(executed).toEqual(['write_file']);
    await assertPaired(repository);
  });

  it('stops on repeated calls across rounds without state progress', async () => {
    const repository = new InMemoryConversationRepository();

    const outcome = await new ChatAgent(
      scriptedProvider([
        [readCandidate('a.txt')],
        [readCandidate('b.txt')],
        [readCandidate('a.txt')],
      ]),
      repository,
      new TokenCounter(),
      okRuntime([readDefinition]),
    ).run(baseRequest, new CancellationSource(), new EventLog());

    expect(outcome).toMatchObject({ status: 'Stopped', reason: 'RepeatedToolCall' });
    await assertPaired(repository);
  });

  it('stops alternating calls (a, b, a, b) on the repeated cycle without state progress', async () => {
    const repository = new InMemoryConversationRepository();

    const outcome = await new ChatAgent(
      scriptedProvider([
        [readCandidate('a.txt')],
        [readCandidate('b.txt')],
        [readCandidate('a.txt')],
        [readCandidate('b.txt')],
      ]),
      repository,
      new TokenCounter(),
      okRuntime([readDefinition]),
    ).run(baseRequest, new CancellationSource(), new EventLog());

    expect(outcome).toMatchObject({ status: 'Stopped', reason: 'RepeatedToolCall' });
    await assertPaired(repository);
  });

  it('stops long tasks with distinct calls at the configured iteration limit', async () => {
    const repository = new InMemoryConversationRepository();
    const execute = vi.fn(async (call) => ({
      callId: call.id,
      toolName: call.name,
      status: 'Success' as const,
      output: 'ok',
      error: null,
      omittedCharacters: 0,
      durationMs: 1,
    }));
    const manyCalls = Array.from({ length: 15 }, (_, i) => readCandidate(`file-${i}.txt`));

    const outcome = await new ChatAgent(
      scriptedProvider([manyCalls]),
      repository,
      new TokenCounter(),
      okRuntime([readDefinition], execute),
    ).run({ ...baseRequest, maxToolIterations: 4 }, new CancellationSource(), new EventLog());

    expect(outcome).toMatchObject({ status: 'Stopped', reason: 'IterationLimit' });
    expect(execute).toHaveBeenCalledTimes(4);
    await assertPaired(repository);
  });

  it('stops after three consecutive malformed calls with MalformedToolCall', async () => {
    const repository = new InMemoryConversationRepository();
    const execute = vi.fn();

    const outcome = await new ChatAgent(
      scriptedProvider([
        [{ id: 'm1', name: 'read_file', arguments: {} }],
        [{ id: 'm2', name: 'read_file', arguments: {} }],
        [{ id: 'm3', name: 'read_file', arguments: {} }],
      ]),
      repository,
      new TokenCounter(),
      okRuntime([readDefinition], execute),
    ).run(baseRequest, new CancellationSource(), new EventLog());

    expect(outcome).toMatchObject({ status: 'Stopped', reason: 'MalformedToolCall' });
    expect(execute).not.toHaveBeenCalled();
    await assertPaired(repository);
  });

  it('returns Cancelled and keeps tool call/result entries paired when cancelled mid-run', async () => {
    const repository = new InMemoryConversationRepository();
    const cancellation = new CancellationSource();

    const outcome = await new ChatAgent(
      scriptedProvider([[readCandidate('a.txt'), readCandidate('b.txt')]]),
      repository,
      new TokenCounter(),
      okRuntime([readDefinition], async (call) => {
        cancellation.cancel();
        return {
          callId: call.id,
          toolName: call.name,
          status: 'Success' as const,
          output: 'ok',
          error: null,
          omittedCharacters: 0,
          durationMs: 1,
        };
      }),
    ).run(baseRequest, cancellation, new EventLog());

    expect(outcome).toMatchObject({ status: 'Cancelled', runId: 'run' });
    await assertPaired(repository);
  });
});
