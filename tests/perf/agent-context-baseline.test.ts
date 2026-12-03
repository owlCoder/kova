import { performance } from 'node:perf_hooks';
import { describe, it } from 'vitest';
import { ChatAgent } from '../../packages/core/src/agents/ChatAgent.js';
import type { AgentRequest } from '../../packages/core/src/agents/AgentRequest.js';
import { ContextBuilder } from '../../packages/core/src/context/ContextBuilder.js';
import { TokenCounter } from '../../packages/core/src/context/TokenCounter.js';
import type {
  Conversation,
  ConversationEntry,
} from '../../packages/core/src/conversations/Conversation.js';
import { InMemoryConversationRepository } from '../../packages/core/src/conversations/InMemoryConversationRepository.js';
import type { LlmProvider } from '../../packages/core/src/providers/LlmProvider.js';
import { CancellationSource } from '../runtime/helpers.js';

function makeConversation(entryCount: number, payloadSize: number): Conversation {
  const entries: ConversationEntry[] = [];
  for (let i = 0; i < entryCount; i++) {
    const turnId = `turn-${Math.floor(i / 2)}`;
    const isUser = i % 2 === 0;
    entries.push({
      id: `e-${i}`,
      turnId,
      stepId: isUser ? null : `step-${i}`,
      omitted: false,
      toolResultOrigin: null,
      message: isUser
        ? { role: 'user', content: `Prompt ${i}: ${'a'.repeat(payloadSize)}` }
        : { role: 'assistant', content: `Reply ${i}: ${'b'.repeat(payloadSize)}`, toolCalls: [] },
    });
  }
  return { id: 'bench-conv', workspaceId: '/bench-ws', entries, summary: null };
}

function makeRequest(overrides: Partial<AgentRequest> = {}): AgentRequest {
  return {
    runId: 'bench-run',
    conversationId: 'bench-conv',
    workspaceId: '/bench-ws',
    prompt: 'Summarize recent changes.',
    modelId: 'bench-model',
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
    toolsEnabled: false,
    imagesSupported: false,
    maxToolIterations: 4,
    commandAllowlist: [],
    testCommand: '',
    ...overrides,
  };
}

function measureMs(samples: number, fn: () => void): { avgMs: number; p95Ms: number } {
  const times: number[] = [];
  for (let i = 0; i < samples; i++) {
    const t0 = performance.now();
    fn();
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  const avgMs = times.reduce((acc, v) => acc + v, 0) / times.length;
  const p95Ms = times[Math.min(times.length - 1, Math.floor(times.length * 0.95))]!;
  return { avgMs, p95Ms };
}

describe('Section 6 baseline: ContextBuilder & ChatAgent local overhead', () => {
  it('measures small vs large conversation context builds and agent runs', async () => {
    const samples = 25;
    const smallConv = makeConversation(10, 120);
    const largeConv = makeConversation(120, 1200);

    const smallBuild = measureMs(samples, () => {
      new ContextBuilder(new TokenCounter()).build({
        systemInstructions: 'You are Kova.',
        projectInstructions: null,
        tools: [],
        activeSkill: null,
        currentUserMessageId: 'cur',
        currentStepId: null,
        conversation: smallConv,
        attachments: [],
        imagesSupported: false,
        settings: makeRequest().context,
      });
    });

    const largeBuild = measureMs(samples, () => {
      new ContextBuilder(new TokenCounter()).build({
        systemInstructions: 'You are Kova.',
        projectInstructions: 'RULE '.repeat(400),
        tools: [],
        activeSkill: null,
        currentUserMessageId: 'cur',
        currentStepId: null,
        conversation: largeConv,
        attachments: [],
        imagesSupported: false,
        settings: makeRequest().context,
      });
    });

    const fakeProvider: LlmProvider = {
      async *streamChat() {
        yield { type: 'TextDelta', text: 'OK' };
        yield {
          type: 'Finished',
          reason: 'Complete',
          usage: { inputTokens: 100, outputTokens: 2 },
        };
      },
    };

    const runTimes: number[] = [];
    let repoSaves = 0;
    for (let i = 0; i < samples; i++) {
      const baseRepo = new InMemoryConversationRepository();
      await baseRepo.save(largeConv);
      const origSave = baseRepo.save.bind(baseRepo);
      baseRepo.save = async (conv) => {
        repoSaves++;
        await origSave(conv);
      };
      const agent = new ChatAgent(fakeProvider, baseRepo, new TokenCounter());
      const t0 = performance.now();
      await agent.run(makeRequest({ runId: `run-${i}` }), new CancellationSource(), { emit() {} });
      runTimes.push(performance.now() - t0);
    }

    const avgRunMs = runTimes.reduce((a, b) => a + b, 0) / runTimes.length;
    const rssMb = (process.memoryUsage().rss / (1024 * 1024)).toFixed(1);

    console.log(
      JSON.stringify({
        environment: { node: process.version, platform: process.platform, arch: process.arch },
        samples,
        smallBuildMs: smallBuild,
        largeBuildMs: largeBuild,
        largeAgentRunAvgMs: Number(avgRunMs.toFixed(3)),
        repoSavesPerRun: Number((repoSaves / samples).toFixed(2)),
        rssMb: Number(rssMb),
      }),
    );
  });
});
