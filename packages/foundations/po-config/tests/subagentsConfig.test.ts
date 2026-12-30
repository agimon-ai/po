import { describe, expect, it } from 'vitest';

import { mergePoConfigs, parsePoConfig } from '../src/services/configPolicy';

describe('subagents config', () => {
  it('reads lists as YAML sequences or the comma text the settings page writes', () => {
    const fromList = parsePoConfig('subagents:\n  excludeTools: [bash, write]\n', 'g.yaml');
    const fromText = parsePoConfig(
      "subagents:\n  model: openai/gpt-5\n  thinking: low\n  excludeTools: ' bash, write,,bash '\n",
      'g.yaml',
    );
    expect(fromList.subagents).toEqual({ excludeTools: ['bash', 'write'] });
    expect(fromText.subagents).toEqual({ model: 'openai/gpt-5', thinking: 'low', excludeTools: ['bash', 'write'] });
  });

  it('rejects unknown keys and bad thinking levels', () => {
    expect(() => parsePoConfig('subagents:\n  modelz: x\n', 'g.yaml')).toThrow(/subagents/);
    expect(() => parsePoConfig('subagents:\n  thinking: loud\n', 'g.yaml')).toThrow(/subagents.thinking/);
    expect(() => parsePoConfig('subagents:\n  excludeTools: [bash, 42]\n', 'g.yaml')).toThrow(/list of strings/);
    expect(() => parsePoConfig('subagents:\n  extensions: [unsupported]\n', 'g.yaml')).toThrow(/unsupported subagents/);
  });

  it('lets a repository override single keys and keep the rest', () => {
    const merged = mergePoConfigs(
      parsePoConfig('subagents:\n  model: a/one\n  fallbackModels: b/two\n', 'g.yaml'),
      parsePoConfig('subagents:\n  model: c/three\n', 'r.yaml'),
    );
    expect(merged.subagents).toEqual({ model: 'c/three', fallbackModels: ['b/two'] });
  });
  it('preserves empty lists so a repository can opt out of global defaults', () => {
    const merged = mergePoConfigs(
      parsePoConfig('subagents:\n  fallbackModels: a/one\n  excludeTools: write\n', 'g.yaml'),
      parsePoConfig("subagents:\n  fallbackModels: []\n  excludeTools: ''\n", 'r.yaml'),
    );
    expect(merged.subagents).toEqual({ fallbackModels: [], excludeTools: [] });
  });
  it('merges one agent model per agent and key, and rejects bad agent entries', () => {
    const merged = mergePoConfigs(
      parsePoConfig(
        'subagents:\n  agents:\n    reviewer: { model: a/one, thinking: high }\n    scout: { model: b/two }\n',
        'g.yaml',
      ),
      parsePoConfig('subagents:\n  model: c/three\n  agents:\n    reviewer: { model: d/four }\n', 'r.yaml'),
    );
    expect(merged.subagents).toEqual({
      model: 'c/three',
      agents: { reviewer: { model: 'd/four', thinking: 'high' }, scout: { model: 'b/two' } },
    });
    expect(() => parsePoConfig('subagents:\n  agents:\n    reviewer: { tools: [bash] }\n', 'g.yaml')).toThrow(
      /subagents.agents.reviewer/,
    );
    expect(() => parsePoConfig('subagents:\n  agents:\n    "bad name": { model: a/one }\n', 'g.yaml')).toThrow(
      /invalid agent name/,
    );
  });
});
