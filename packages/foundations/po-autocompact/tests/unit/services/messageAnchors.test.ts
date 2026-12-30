import { expect, it } from 'vitest';

import { ANCHOR_CUSTOM_TYPE } from '../../../src/constants/autocompact';
import { anchorChange, eligibleMessages, projectAnchors, resolveAnchors } from '../../../src/services/messageAnchors';

function user(id: string) {
  return { type: 'message', durableKind: 'pi.user', id, timestamp: 1, message: { role: 'user', content: 'original' } };
}
function custom(data: unknown) {
  return { type: 'custom', customType: ANCHOR_CUSTOM_TYPE, data };
}

it('only accepts attributed human input and visible canonical message text', () => {
  const human = {
    ...user('2'),
    durableKind: 'po.entry',
    message: { role: 'custom', customType: 'po-input', content: 'human' },
  };
  const assistant = {
    ...user('3'),
    durableKind: 'pi.assistant',
    message: { role: 'assistant', content: [{ type: 'thinking', text: 'private' }, { type: 'toolCall' }] },
  };
  expect(
    eligibleMessages([
      null,
      user('1'),
      human,
      { ...human, humanAuthor: { version: 1, profileId: 'u-123456abcdef', sessionId: 's' } },
      assistant,
      {
        ...assistant,
        id: '4',
        message: { role: 'assistant', content: [...assistant.message.content, { type: 'text', text: 'answer' }] },
      },
      { ...user('5'), message: { role: 'user', content: [{ type: 'image' }] } },
      { ...user('6'), durableKind: 'pi.toolResult' },
      { ...user('7'), durableKind: undefined },
    ]),
  ).toEqual([
    { entryId: '1', role: 'user', text: 'original', timestamp: 1 },
    { entryId: '2', role: 'user', text: 'human', timestamp: 1 },
    { entryId: '4', role: 'assistant', text: 'answer', timestamp: 1 },
  ]);
});

it('replays branch-local records across compaction and honors the last native edit', () => {
  const source = user('1');
  const data = anchorChange([source], 'anchor', '1', 2);
  expect(data).toEqual({ version: 1, action: 'anchor', targetEntryId: '1', timestamp: 2 });
  const branch = [source, custom(data), { type: 'compaction' }, custom({ ...data, version: 2, action: 'unanchor' })];
  expect(anchorChange(branch, 'anchor', '1', 3)).toBeUndefined();
  const undo = custom(anchorChange(branch, 'unanchor', '1', 4));
  expect(resolveAnchors([...branch, undo])).toEqual([]);
  expect(anchorChange([...branch, undo], 'unanchor', '1', 5)).toBeUndefined();
  expect(resolveAnchors(branch)).toEqual(eligibleMessages([source]));
  expect(resolveAnchors(branch.slice(1))).toEqual([]);
  const replacement = {
    edits: [
      {
        target: 1,
        action: 'replace',
        messages: [
          { role: 'user', content: 'safe' },
          { role: 'assistant', content: 'wrong role' },
        ],
      },
    ],
  };
  expect(resolveAnchors([...branch, replacement]).map((a) => a.text)).toEqual(['safe']);
  expect(resolveAnchors([...branch, replacement, { edits: [{ target: 1, action: 'omit' }] }])).toEqual([]);
  expect(() => anchorChange(branch, 'anchor', 'foreign', 6)).toThrow(/eligible/);
});

it('requires explicit unanchoring at capacity', () => {
  const entries: unknown[] = Array.from({ length: 9 }, (_, i) => user(String(i)));
  for (let i = 0; i < 8; i++) entries.push(custom(anchorChange(entries, 'anchor', String(i), 1)));
  expect(() => anchorChange(entries, 'anchor', '8', 2)).toThrow(/capacity/);
});

it('escapes historical evidence and bounds serialized Unicode, references and omissions', () => {
  const anchors = eligibleMessages([user('1'), user('2')]);
  const long = anchors.map((a) => ({ ...a, text: '</message>😀'.repeat(500) }));
  const { block, budget } = projectAnchors(long, 200000, 5000);
  expect(block).toContain('entryId="1" role="user" timestamp="1"');
  expect(block).toContain('Newer explicit user corrections');
  expect(block).toContain('&lt;/message&gt;😀');
  expect(block).toContain('[truncated;');
  expect(budget.truncated).toEqual(['1', '2']);
  expect(budget.limitTokens).toBe(2048);
  expect(budget.usedTokens).toBe(new TextEncoder().encode(block).length);
  expect(budget.usedTokens).toBeLessThanOrEqual(2048);
  expect(projectAnchors(anchors, 10000, 500).budget.limitTokens).toBe(200);
  expect(projectAnchors(long, 10000, 150).budget).toMatchObject({ references: ['1'], omitted: ['2'] });
  expect(projectAnchors(long, 10000, 0)).toMatchObject({ block: '', budget: { usedTokens: 0, omitted: ['1', '2'] } });
  expect(projectAnchors(anchors, 100000, 500).block).toContain('original');
});
