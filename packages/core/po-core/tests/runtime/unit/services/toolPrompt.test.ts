import { describe, expect, it } from 'vitest';

import { formatToolPrompt, formatToolPromptWithSpans } from '../../../../src/services/toolPrompt';

describe('tool prompt block', () => {
  it('lists tools with a snippet, de-duplicates guidelines, and keeps Pi ordering', () => {
    expect(
      formatToolPrompt([
        { name: 'write_plan', promptSnippet: 'Save the implementation plan' },
        {
          name: 'complete_plan',
          promptSnippet: 'Request exit-or-continue approval',
          promptGuidelines: ['Call complete_plan without a decision.', 'Shared rule.'],
        },
        { name: 'read', promptGuidelines: ['Shared rule.'] },
      ]),
    ).toBe(
      [
        'Available tools:',
        '- write_plan: Save the implementation plan',
        '- complete_plan: Request exit-or-continue approval',
        '',
        'Guidelines:',
        '- Call complete_plan without a decision.',
        '- Shared rule.',
      ].join('\n'),
    );
  });

  it('credits only matching guidance, retaining direct and transported owners on one span', () => {
    const member = { source: '@test/files', name: 'files.read' };
    const { text, spans } = formatToolPromptWithSpans([
      {
        name: 'exec',
        promptGuidelines: ['common', 'local'],
        promptGuidelineContributions: [
          { ...member, text: 'common' },
          { ...member, text: 'removed' },
        ],
      },
      { name: 'read', promptGuidelines: ['common'] },
    ]);
    expect(text).toBe('Guidelines:\n- common\n- local');
    expect(spans).toMatchObject([{ owners: [{ tool: 'exec', ...member }, 'read'] }, { owners: ['exec'] }]);
  });

  it('is empty when no tool contributes prompt text, so the prompt gains no blank section', () => {
    expect(formatToolPrompt([{ name: 'read' }, { name: 'bash', promptSnippet: '  ' }])).toBe('');
  });
  it('locates exact multiline snippets and shared guidelines, including guideline-only sections', () => {
    expect(formatToolPromptWithSpans([])).toEqual({ text: '', spans: [] });
    const entries = [
      { name: 'read', promptSnippet: 'First\nsecond', promptGuidelines: ['shared', 'shared'] },
      { name: 'grep', promptGuidelines: ['shared', ' ', 'only grep'] },
    ];
    const { text, spans } = formatToolPromptWithSpans(entries);
    expect(text).toBe('Available tools:\n- read: First\nsecond\n\nGuidelines:\n- shared\n- only grep');
    expect(spans.map(({ start, end, owners }) => [text.slice(start, end), owners])).toEqual([
      ['- read: First\nsecond', ['read']],
      ['- shared', ['read', 'grep']],
      ['- only grep', ['grep']],
    ]);
    const only = formatToolPromptWithSpans(entries.slice(1));
    expect(only.text).toBe('Guidelines:\n- shared\n- only grep');
    expect(only.spans.map(({ start, end }) => only.text.slice(start, end))).toEqual(['- shared', '- only grep']);
  });
});
