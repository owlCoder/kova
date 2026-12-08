import type { CancellationToken } from '../common/CancellationToken.js';
import type { Conversation, ConversationEntry } from '../conversations/Conversation.js';
import type { ConversationRepository } from '../conversations/ConversationRepository.js';
import type { ToolCall } from '../tools/ToolCall.js';
import type { ToolResult } from '../tools/ToolResult.js';
import type { ToolRuntime } from '../tools/ToolRuntime.js';
import type { AgentEventSink } from './AgentEventSink.js';
import type { AgentRequest } from './AgentRequest.js';

export async function runPostEditTests(params: {
  request: AgentRequest;
  stepId: string;
  runtime: ToolRuntime;
  repository: ConversationRepository;
  conversation: Conversation;
  cancellation: CancellationToken;
  events: AgentEventSink;
}): Promise<Conversation> {
  const { request, stepId, runtime, repository, cancellation, events } = params;
  let conversation = params.conversation;
  const testCall: ToolCall = {
    id: `${stepId}-tests`,
    name: 'run_command',
    arguments: { command: request.testCommand },
  };
  const assistantTestEntry: ConversationEntry = {
    id: `${testCall.id}-assistant`,
    turnId: request.runId,
    stepId,
    message: { role: 'assistant', content: '', toolCalls: [testCall] },
    toolResultOrigin: null,
    omitted: false,
  };
  conversation = { ...conversation, entries: [...conversation.entries, assistantTestEntry] };
  await repository.save(conversation);

  events.emit({ type: 'StateChanged', state: 'ValidatingTool' });
  let testResult: ToolResult;
  try {
    testResult = await runtime.execute(
      testCall,
      request.mode,
      request.commandAllowlist,
      cancellation,
      events,
      request.runId,
      request.phase ?? 'Testing',
    );
  } catch {
    testResult = {
      callId: testCall.id,
      toolName: 'run_command',
      status: cancellation.isCancellationRequested ? 'Cancelled' : 'Error',
      output: '',
      error: {
        code: cancellation.isCancellationRequested ? 'Cancelled' : 'ToolRuntimeFailed',
        message: cancellation.isCancellationRequested
          ? 'Automatic test execution cancelled'
          : 'Automatic test execution failed',
        details: {},
      },
      omittedCharacters: 0,
      durationMs: 0,
    };
  }

  const cap = request.context.maxToolOutputCharacters;
  const content = JSON.stringify({
    status: testResult.status,
    output: testResult.output.slice(0, cap),
    error: testResult.error
      ? {
          code: testResult.error.code.slice(0, 128),
          message: testResult.error.message.slice(0, 1000),
          details: {},
        }
      : null,
  });
  conversation = {
    ...conversation,
    entries: [
      ...conversation.entries,
      {
        id: `${testCall.id}-result`,
        turnId: request.runId,
        stepId,
        message: { role: 'tool', callId: testCall.id, toolName: 'run_command', content },
        omitted: false,
        toolResultOrigin: 'BuiltIn',
      },
    ],
  };
  await repository.save(conversation);
  return conversation;
}
