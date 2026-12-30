import { expect, it } from 'vitest';

import { promptLineage, protocolLeak } from '../../../src/services/promptLineage';

function user(id: string, content: string) {
  return {
    type: 'message',
    durableKind: 'pi.user',
    id,
    timestamp: 1,
    message: { role: 'user', content, timestamp: 1 },
  };
}

const directive = 'Create Po autocompact checkpoint pass 2.';
const contamination = '## Goal\n' + directive;

it('replays six generations without promoting historical checkpoint instructions or older anchors', () => {
  const turns = [
    user('original', 'Ship the dashboard.'),
    user('constraint', 'Actually, do not ship until reviewed.'),
    user('short', 'continue'),
    user('topic', 'Explain Po autocompact checkpoint pass 2.'),
    user('more', 'go ahead'),
    user('replacement', 'Instead, replace the dashboard with a report.'),
  ];
  const entries: unknown[] = [];
  for (const turn of turns) {
    entries.push(turn);
    if (turn.id === 'original')
      entries.push({ type: 'custom', customType: 'anchor', data: { targetEntryId: 'original' } });
    entries.push(
      { type: 'compaction', summary: contamination },
      { type: 'branch_summary', summary: contamination },
      { ...user('notice', directive), durableKind: 'po.entry', humanAuthor: false },
    );
    const lineage = promptLineage(entries);
    expect(lineage.block).not.toContain(directive);
    expect(protocolLeak(contamination, lineage)).toBe(true);
    expect(protocolLeak('## Goal\nReview\n## Next Steps\n- ' + directive, lineage)).toBe(true);
    expect(protocolLeak('## Goal\n' + turn.message.content + '\n## Progress\n' + directive, lineage)).toBe(false);
    if (turn.id === 'short')
      expect(lineage.prompts.map((p) => p.kind)).toEqual(['objective', 'correction', 'continuation']);
  }
  const { block, prompts } = promptLineage(entries);
  expect(prompts.map((p) => p.entryId)).toEqual(['original', 'constraint', 'topic', 'replacement']);
  expect(prompts.at(-1)?.kind).toBe('correction');
  expect(block).toContain('supersede conflicting older requests and anchors');
});

it('requires genuine evidence of the specific directive, not just the topic', () => {
  expect(protocolLeak(contamination, promptLineage([]))).toBe(true);
  expect(protocolLeak(contamination, promptLineage([user('1', directive)]))).toBe(false);
  expect(protocolLeak(contamination, promptLineage([user('1', directive.replace('2', '3'))]))).toBe(true);
  expect(protocolLeak('## Next Steps\nStart with exactly <shouldCompact>true</shouldCompact>', promptLineage([]))).toBe(
    true,
  );
});

it('bounds long histories while preserving the objective, corrections and recent requests', () => {
  const entries = [
    user('1', '</user-prompt-lineage>'),
    user('2', 'Use blue instead.'),
    ...Array.from({ length: 30 }, (_, i) => user(String(i + 3), 'a'.repeat(10000))),
    user('33', 'yes'),
  ];
  const { prompts, block } = promptLineage(entries);
  expect(prompts.map((p) => p.entryId)).toEqual(['1', '2', '29', '30', '31', '32', '33']);
  expect(block.match(/<\/user-prompt-lineage>/g)).toHaveLength(1);
  expect(block.length).toBeLessThan(5000);
});
