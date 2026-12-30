import { type ToolEntry, tokensForTool } from '@agimon-ai/po-core/toolInventory';
import { describe, expect, it } from 'vitest';

// One token per character keeps the arithmetic checkable by hand; the real
// tokenizer is injected by the caller and is not this module's concern.
const countChars = (text: string): number => text.length;

function entry(overrides: Partial<ToolEntry> = {}): ToolEntry {
  return { name: 'read', description: 'Reads a file', active: true, ...overrides };
}

describe('tokensForTool', () => {
  it('prices the tool-list payload from name, description, and parameters', () => {
    const tool = entry({ parameters: { type: 'object' } });
    const expected = JSON.stringify({
      name: 'read',
      description: 'Reads a file',
      parameters: { type: 'object' },
    }).length;

    expect(tokensForTool(tool, countChars)).toEqual({
      schemaTokens: expected,
      promptTokens: 0,
      totalTokens: expected,
    });
  });

  // The trap this function exists to avoid. Pi takes `toolSnippets` and
  // `promptGuidelines` as system-prompt inputs, separately from the tool list,
  // so a schema-only estimate silently undercounts any tool carrying prose.
  it('counts the system-prompt payload that never appears in the schema', () => {
    const bare = tokensForTool(entry(), countChars);
    const chatty = tokensForTool(entry({ promptSnippet: 'abc', promptGuidelines: ['de', 'f'] }), countChars);

    expect(chatty.schemaTokens).toBe(bare.schemaTokens);
    // 'abc\nde\nf' is eight characters, joined with one newline per bullet.
    expect(chatty.promptTokens).toBe(8);
    expect(chatty.totalTokens).toBe(bare.schemaTokens + 8);
  });

  it('charges nothing for prose a tool does not carry', () => {
    expect(tokensForTool(entry({ promptGuidelines: [] }), countChars).promptTokens).toBe(0);
  });

  it('omits absent fields rather than pricing the word undefined', () => {
    const nameOnly = tokensForTool({ name: 'x', active: true }, countChars);

    expect(nameOnly.schemaTokens).toBe(JSON.stringify({ name: 'x' }).length);
  });
});
