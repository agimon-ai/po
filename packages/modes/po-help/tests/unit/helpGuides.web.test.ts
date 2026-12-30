import { describe, expect, it } from 'vitest';

import {
  helpGuideCategories,
  helpGuidesView,
} from '../../src/extensions/workspaces/sessions/(frontend)/dock/_lib/helpGuidesView';
import { helpGuides } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_lib/helpGuides';
import { parseHelpGuideSet } from '../../src/types/helpGuides';

const guide = {
  id: 'budget',
  question: 'Set a goal?',
  answer: 'Use **Goal**.\nSet a token budget.',
  keywords: ['limit'],
};
const set = { version: 1, label: 'Goal', guides: [guide] };

describe('help guide parse gate', () => {
  it('trims text, preserves literal answers and returns detached data', () => {
    const parsed = parseHelpGuideSet({ ...set, label: ' Goal ', guides: [{ ...guide, id: ' budget ', order: 0 }] });
    expect(parsed).toEqual({ ...set, guides: [{ ...guide, order: 0 }] });
    expect(parsed?.guides[0]).not.toBe(guide);
    expect(parseHelpGuideSet({ ...set, guides: [] })).toEqual({ ...set, guides: [] });
  });

  it.each([
    null,
    [],
    { ...set, version: 2 },
    { ...set, label: ' ' },
    { ...set, label: 'x'.repeat(81) },
    { ...set, guides: 'wrong' },
    { ...set, guides: Array(65).fill(guide) },
    { ...set, guides: [guide, { ...guide, id: ' budget ' }] },
    ...[
      null,
      { ...guide, id: '' },
      { ...guide, question: ' ' },
      { ...guide, answer: '' },
      { ...guide, id: 'x'.repeat(81) },
      { ...guide, question: 'x'.repeat(241) },
      { ...guide, answer: 'x'.repeat(4001) },
      { ...guide, order: Infinity },
      { ...guide, order: NaN },
      { ...guide, order: '1' },
      { ...guide, keywords: 'limit' },
      { ...guide, keywords: [null] },
      { ...guide, keywords: [' '] },
      { ...guide, keywords: ['x'.repeat(65)] },
      { ...guide, keywords: Array(17).fill('x') },
    ].map((entry) => ({ ...set, guides: [entry] })),
  ])('rejects malformed or oversized fills %#', (input) => {
    expect(parseHelpGuideSet(input)).toBeNull();
  });

  it('accepts size boundaries', () => {
    expect(
      parseHelpGuideSet({
        version: 1,
        label: 'x'.repeat(80),
        guides: Array.from({ length: 64 }, (_, i) => ({
          id: String(i).padStart(80, 'x'),
          question: 'x'.repeat(240),
          answer: 'x'.repeat(4000),
          keywords: Array(16).fill('x'.repeat(64)),
          order: -1,
        })),
      }),
    ).not.toBeNull();
  });
});

describe('help guide search', () => {
  const fills = [{ pluginId: 'goal', id: 'guide', order: 10, data: parseHelpGuideSet(set)! }];
  it('AND-matches case-insensitive substrings across label, question, answer and keywords', () => {
    for (const query of ['  GOAL\n limit  ', 'set token', 'budg', '**goal**', '']) {
      expect(helpGuidesView(fills, query)).toEqual(fills);
    }
    expect(helpGuidesView(fills, 'goal absent')).toEqual([]);
    expect(helpGuidesView([], '')).toEqual([]);
  });
  it('keeps registry group order, sorts guides, drops empty groups and leaves input unchanged', () => {
    const second = {
      ...fills[0],
      pluginId: 'help',
      data: {
        version: 1 as const,
        label: 'Help',
        guides: [
          { ...guide, id: 'z', question: 'Zebra', order: 1 },
          { ...guide, id: 'b', question: 'Beta' },
          { ...guide, id: 'a', question: 'Alpha' },
        ],
      },
    };
    const result = helpGuidesView([second, ...fills], '');
    expect(result.map((fill) => fill.pluginId)).toEqual(['help', 'goal']);
    expect(result[0].data.guides.map((entry) => entry.id)).toEqual(['a', 'b', 'z']);
    expect(second.data.guides.map((entry) => entry.id)).toEqual(['z', 'b', 'a']);
    expect(helpGuidesView([{ ...second, data: { ...second.data, guides: [] } }, ...fills], '')).toEqual(fills);
  });
});

it('searches translated guide questions while keeping guide ids stable', () => {
  const data = parseHelpGuideSet(helpGuides)!;
  const fills = [{ pluginId: 'help', id: 'Help', order: 0, data }];
  const found = helpGuidesView(fills, '帮助模式', (key, fallback) =>
    key === 'help.guides.whatDoesHelpModeDo' ? '帮助模式有什么作用？' : fallback,
  );
  expect(found[0]?.data.guides.map((guide) => guide.id)).toEqual(['about']);
  expect(data.guides.length).toBeGreaterThanOrEqual(2);
});

it('translates contributed seed metadata before searching and preserves fallback data and identity', () => {
  const data = parseHelpGuideSet({
    ...set,
    labelKey: 'goal.help.label',
    guides: [{ ...guide, questionKey: 'goal.help.budget.question', answerKey: 'goal.help.budget.answer' }],
  })!;
  const fills = [{ pluginId: 'goal', id: 'guide', order: 10, data }];
  const zh: Record<string, string> = {
    'goal.help.label': '目标',
    'goal.help.budget.question': '设置目标？',
    'goal.help.budget.answer': '使用目标。设置令牌预算。',
  };
  const t = (key: string, fallback: string) => zh[key] ?? fallback;
  expect(helpGuidesView(fills, '令牌', t)[0]).toMatchObject({
    pluginId: 'goal',
    id: 'guide',
    data: { label: '目标', guides: [{ id: 'budget', question: '设置目标？' }] },
  });
  expect(helpGuidesView(fills, 'token')[0]?.data.guides[0]?.answer).toBe(guide.answer);
  expect(data.guides[0]?.question).toBe(guide.question);
  expect(helpGuidesView(fills, '', (_key, fallback) => fallback)).toEqual(fills);
  expect(parseHelpGuideSet({ ...set, labelKey: 'invalid' })).toBeNull();
  expect(parseHelpGuideSet({ ...set, guides: [{ ...guide, questionKey: 1 }] })).toBeNull();
});

describe('help guide categories', () => {
  const group = (pluginId: string, category?: string) => ({
    pluginId,
    id: pluginId,
    data: parseHelpGuideSet({ ...set, ...(category === undefined ? {} : { category }) })!,
  });

  it('keeps a trimmed category and rejects a malformed one', () => {
    expect(parseHelpGuideSet({ ...set, category: ' work ' })?.category).toBe('work');
    expect(parseHelpGuideSet(set)).not.toHaveProperty('category');
    for (const category of [1, ' ', 'x'.repeat(41)]) expect(parseHelpGuideSet({ ...set, category })).toBeNull();
  });

  it('orders the known categories, keeps registry order inside each, and lists the rest under More', () => {
    const groups = [
      group('git', 'build'),
      group('other'),
      group('goal', 'work'),
      group('odd', 'unknown'),
      group('plan', 'work'),
    ];
    const result = helpGuideCategories(groups, (key, fallback) => (key === 'help.ui.more' ? 'Thêm' : fallback));
    expect(
      result.map((category) => [category.id, category.label, category.groups.map((entry) => entry.pluginId)]),
    ).toEqual([
      ['work', 'Plan and steer work', ['goal', 'plan']],
      ['build', 'Build software', ['git']],
      ['more', 'Thêm', ['other', 'odd']],
    ]);
    expect(helpGuideCategories([])).toEqual([]);
  });
});
