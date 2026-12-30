import { convertToLlm } from '@agimon-ai/po-agent/sessionFormat';
import { expect, it } from 'vitest';

import { sessionEntryToContextMessages } from '../src/exports/legacyContext';

const at = '2026-01-02T03:04:05.000Z';
const base = { parentId: null, timestamp: at };

// One entry of each kind the projection distinguishes, including the null-content repairs.
const entries = [
  { ...base, id: 'u', type: 'message', message: { role: 'user', content: 'hi', timestamp: 1 } },
  { ...base, id: 'n', type: 'message', message: { role: 'assistant', content: null, timestamp: 2 } },
  { ...base, id: 's', type: 'message', message: { role: 'system', content: null, timestamp: 3 } },
  {
    ...base,
    id: 'b',
    type: 'message',
    message: {
      role: 'bashExecution',
      command: 'ls',
      output: 'a',
      exitCode: 2,
      cancelled: false,
      truncated: true,
      fullOutputPath: '/tmp/out',
      timestamp: 4,
    },
  },
  {
    ...base,
    id: 'x',
    type: 'message',
    message: {
      role: 'bashExecution',
      command: 'ls',
      output: '',
      exitCode: 0,
      cancelled: true,
      truncated: false,
      excludeFromContext: true,
      timestamp: 5,
    },
  },
  {
    ...base,
    id: 'cancelled',
    type: 'message',
    message: {
      role: 'bashExecution',
      command: 'ls',
      output: '',
      exitCode: 2,
      cancelled: true,
      truncated: false,
      timestamp: 5,
    },
  },
  { ...base, id: 'c', type: 'custom_message', customType: 'note', content: 'text', display: true, details: { a: 1 } },
  { ...base, id: 'cn', type: 'custom_message', customType: 'note', display: false },
  { ...base, id: 'bs', type: 'branch_summary', summary: 'went left', fromId: 'u' },
  { ...base, id: 'bse', type: 'branch_summary', summary: '', fromId: 'u' },
  { ...base, id: 'k', type: 'compaction', summary: 'earlier', tokensBefore: 99, firstKeptEntryId: 'u' },
  {
    ...base,
    id: 'ks',
    type: 'compaction',
    summary: 'earlier',
    tokensBefore: 99,
    firstKeptEntryId: 'u',
    systemMessage: { role: 'system', content: 'sys', timestamp: 6 },
  },
  { ...base, id: 'p', type: 'custom', customType: 'state', data: {} },
] as unknown as Parameters<typeof sessionEntryToContextMessages>[0][];

it('repairs legacy null content and keeps plain custom entries out of context', () => {
  const projected = entries.flatMap(sessionEntryToContextMessages);
  expect(projected).toContainEqual({ role: 'assistant', content: [], timestamp: 2 });
  expect(projected).toContainEqual({ role: 'system', content: '', timestamp: 3 });
  expect(projected.at(-2)).toMatchObject({ role: 'system', content: 'sys' });
  expect(projected.at(-1)).toMatchObject({ role: 'compactionSummary', summary: 'earlier' });
  expect(convertToLlm(projected).filter(({ role }) => role === 'user')).toContainEqual(
    expect.objectContaining({ content: [{ type: 'text', text: 'text' }] }),
  );
});
