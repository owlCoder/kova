import type { CancellationToken } from '../common/CancellationToken.js';
import { TokenCounter } from '../context/TokenCounter.js';
import type { ContextUsage } from '../context/ContextUsage.js';
import type { Conversation } from '../conversations/Conversation.js';
import type { JsonValue } from '../common/JsonValue.js';
import type { ChatRequest } from '../providers/ChatRequest.js';
import type { LlmProvider } from '../providers/LlmProvider.js';
import type { ToolCallCandidate } from '../tools/ToolCallCandidate.js';
import type { AgentEventSink } from './AgentEventSink.js';

const MAX_RESPONSE_TEXT_CHARACTERS = 65_536;
const MAX_THINKING_CHARACTERS = 16_000;
const MAX_TOOL_CALL_CANDIDATES = 32;

export interface StreamConsumptionResult {
  readonly text: string;
  readonly candidates: readonly ToolCallCandidate[];
  readonly finishReason: 'Complete' | 'ToolCalls' | 'Length';
  readonly finished: boolean;
  readonly conversation: Conversation;
}

export async function consumeProviderStream(params: {
  provider: LlmProvider;
  counter: TokenCounter;
  streamRequest: ChatRequest;
  builtUsage: ContextUsage;
  conversation: Conversation;
  messageId: string;
  cancellation: CancellationToken;
  events: AgentEventSink;
  onTextDelta?: (delta: string) => void;
}): Promise<StreamConsumptionResult> {
  const {
    provider,
    counter,
    streamRequest,
    builtUsage,
    messageId,
    cancellation,
    events,
    onTextDelta,
  } = params;

  let conversation = params.conversation;
  let text = '';
  let thinkingCharacters = 0;
  const candidates: ToolCallCandidate[] = [];
  let finishReason: 'Complete' | 'ToolCalls' | 'Length' = 'Complete';
  let finished = false;

  for await (const event of provider.streamChat(streamRequest, cancellation)) {
    cancellation.throwIfCancellationRequested();
    if (event.type === 'TextDelta') {
      text += event.text;
      onTextDelta?.(event.text);
      if (text.length > MAX_RESPONSE_TEXT_CHARACTERS) {
        throw new Error('Model response exceeds the text limit.');
      }
      events.emit({ type: 'ResponseDelta', messageId, text: event.text });
    } else if (
      event.type === 'ThinkingDelta' &&
      streamRequest.thinkingEnabled &&
      thinkingCharacters < MAX_THINKING_CHARACTERS
    ) {
      const delta = event.text.slice(0, MAX_THINKING_CHARACTERS - thinkingCharacters);
      thinkingCharacters += delta.length;
      events.emit({ type: 'ThinkingDelta', messageId, text: delta });
    } else if (event.type === 'ToolCallReady') {
      if (candidates.length >= MAX_TOOL_CALL_CANDIDATES) {
        throw new Error('Model requested too many tool calls in one response.');
      }
      candidates.push(event.candidate);
    } else if (event.type === 'MalformedToolCall') {
      if (candidates.length >= MAX_TOOL_CALL_CANDIDATES) {
        throw new Error('Model requested too many tool calls in one response.');
      }
      candidates.push({
        id: event.callId,
        name: event.toolName ?? '',
        arguments: event.message.slice(0, 1000) as JsonValue,
      });
    } else if (event.type === 'Finished') {
      finished = true;
      finishReason = event.reason;
      if (event.usage) {
        conversation = {
          ...conversation,
          usage: {
            inputTokens: (conversation.usage?.inputTokens ?? 0) + event.usage.inputTokens,
            outputTokens: (conversation.usage?.outputTokens ?? 0) + event.usage.outputTokens,
            runs: (conversation.usage?.runs ?? 0) + 1,
          },
        };
        counter.reconcile(builtUsage.estimatedInputTokens, event.usage);
        events.emit({
          type: 'ContextUpdated',
          usage: {
            ...builtUsage,
            actualInputTokens: event.usage.inputTokens,
            actualOutputTokens: event.usage.outputTokens,
          },
        });
      }
    }
  }

  return { text, candidates, finishReason, finished, conversation };
}
