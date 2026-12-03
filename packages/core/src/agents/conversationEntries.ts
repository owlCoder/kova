import type { Conversation, ConversationEntry } from '../conversations/Conversation.js';
import type { ToolCall } from '../tools/ToolCall.js';
import type { ToolDefinition } from '../tools/ToolDefinition.js';
import type { ToolResult } from '../tools/ToolResult.js';

type UserContent = Extract<ConversationEntry['message'], { role: 'user' }>['content'];

export function appendUserEntry(
  conversation: Conversation,
  runId: string,
  content: UserContent,
): Conversation {
  const userId = `${runId}-user`;
  // The host may have persisted this entry before its started-snapshot; never duplicate it.
  if (conversation.entries.some((entry) => entry.id === userId)) return conversation;
  return {
    ...conversation,
    entries: [
      ...conversation.entries,
      {
        id: userId,
        turnId: runId,
        stepId: null,
        message: { role: 'user', content },
        toolResultOrigin: null,
        omitted: false,
      },
    ],
  };
}

export function appendAssistantEntry(
  conversation: Conversation,
  runId: string,
  stepId: string,
  messageId: string,
  content: string,
): Conversation {
  const entry: ConversationEntry = {
    id: messageId,
    turnId: runId,
    stepId,
    message: { role: 'assistant', content, toolCalls: [] },
    toolResultOrigin: null,
    omitted: false,
  };
  return { ...conversation, entries: [...conversation.entries, entry] };
}

export function attachAssistantToolCall(
  conversation: Conversation,
  messageId: string,
  call: ToolCall,
): Conversation {
  return {
    ...conversation,
    entries: conversation.entries.map((entry) =>
      entry.id === messageId && entry.message.role === 'assistant'
        ? {
            ...entry,
            message: { ...entry.message, toolCalls: [...entry.message.toolCalls, call] },
          }
        : entry,
    ),
  };
}

export function appendValidationRepairEntry(
  conversation: Conversation,
  runId: string,
  stepId: string,
  callId: string,
  code: string,
  message: string,
  repairAttempt: number,
): Conversation {
  return {
    ...conversation,
    entries: [
      ...conversation.entries,
      {
        id: `${callId}-repair`,
        turnId: runId,
        stepId,
        message: {
          role: 'user',
          content: JSON.stringify({
            toolError: {
              code,
              message,
              executed: false,
              repairAttempt,
              repairLimit: 2,
            },
          }),
        },
        omitted: false,
        toolResultOrigin: null,
      },
    ],
  };
}

export function appendToolResultEntry(
  conversation: Conversation,
  runId: string,
  stepId: string,
  call: ToolCall,
  result: ToolResult,
  originKind: ToolDefinition['origin']['kind'],
  maxToolOutputCharacters: number,
): Conversation {
  const content = JSON.stringify({
    status: result.status,
    output: result.output.slice(0, maxToolOutputCharacters),
    error: result.error
      ? {
          code: result.error.code.slice(0, 128),
          message: result.error.message.slice(0, 1000),
          details: {},
        }
      : null,
    ...(result.output.length > maxToolOutputCharacters
      ? {
          omitted: result.output.length - maxToolOutputCharacters,
          hint: 'Read a narrower range or search fewer matches.',
        }
      : {}),
  });
  return {
    ...conversation,
    entries: [
      ...conversation.entries,
      {
        id: `${call.id}-result`,
        turnId: runId,
        stepId,
        message: { role: 'tool', callId: call.id, toolName: call.name, content },
        omitted: false,
        toolResultOrigin: originKind === 'Mcp' ? 'Mcp' : 'BuiltIn',
      },
    ],
  };
}
