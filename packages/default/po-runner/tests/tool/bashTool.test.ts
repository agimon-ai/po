import { Value } from 'typebox/value';
import { describe, expect, it, vi } from 'vitest';

import { createHeadlessBashTool } from '../../src/exports/bashTool';

describe('createHeadlessBashTool', () => {
  it('registers an array-only serial tool with explicit output and interactive guidance', () => {
    const tool = createHeadlessBashTool(vi.fn(), { PO_RUNNER_BG_THRESHOLD_MS: '120000' });
    expect(tool.name).toBe('bash');
    expect(tool.executionMode).toBe('serial');
    expect(tool.parameters.properties.command.type).toBe('array');
    expect(Value.Check(tool.parameters, { command: ['pwd'] })).toBe(true);
    expect(Value.Check(tool.parameters, { command: ['prepare', 'prompt'], interactive: true })).toBe(true);
    for (const command of ['pwd', [], [''], Array(33).fill('pwd'), ['x'.repeat(65_537)]])
      expect(Value.Check(tool.parameters, { command })).toBe(false);
    expect(tool.promptSnippet).toContain('bounded foreground output');
    const guidance = tool.promptGuidelines?.join('\n');
    expect(guidance).toContain('120 seconds');
    expect(guidance).toContain('background: true');
    expect(guidance).toContain('only to the last command');
    expect(guidance).toContain('Do not pipe or redirect');
    expect(tool.description).toContain('head, or tail');
  });
});
