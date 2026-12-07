import { describe, expect, it } from 'vitest';
import { ToolInputValidator } from '../../packages/core/src/tools/ToolInputValidator.js';
import type { ToolDefinition } from '../../packages/core/src/tools/ToolDefinition.js';

const baseTool: ToolDefinition = {
  name: 'sample_tool',
  description: 'Sample tool',
  inputSchema: {
    type: 'object',
    properties: {
      text: { type: 'string' },
    },
    additionalProperties: true,
  },
  risk: 'ReadOnly',
  origin: { kind: 'BuiltIn' },
};

describe('ToolInputValidator hardening', () => {
  const validator = new ToolInputValidator();

  it('rejects oversized raw JSON argument payloads before parsing', () => {
    const huge = JSON.stringify({ text: 'a'.repeat(600 * 1024) });
    const result = validator.validate({ id: '1', name: 'sample_tool', arguments: huge }, baseTool);
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.code).toBe('InvalidArguments');
    }
  });

  it('rejects prototype-polluting keys in tool arguments', () => {
    const raw = '{"__proto__":{"polluted":true},"text":"ok"}';
    const result = validator.validate({ id: '2', name: 'sample_tool', arguments: raw }, baseTool);
    expect(result.valid).toBe(false);
  });

  it('rejects forbidden prototype segments in $ref pointers', () => {
    const toolWithBadRef: ToolDefinition = {
      ...baseTool,
      inputSchema: {
        $ref: '#/__proto__/toString',
      },
    };
    const result = validator.validate(
      { id: '3', name: 'sample_tool', arguments: { text: 'ok' } },
      toolWithBadRef,
    );
    expect(result.valid).toBe(false);
  });
});
