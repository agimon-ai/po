import type { ContextGroup } from '@agimon-ai/po-web-dashboard/core';
import { describe, expect, it } from 'vitest';

import { contextRows } from '../src/components/contextRows';

const groups: ContextGroup[] = [
  {
    id: 'copilot',
    label: 'copilot',
    kind: 'preset',
    detail: '',
    tokens: 30,
    inactiveTokens: 3,
    items: [
      { owner: 'po-read', source: 'extension', itemKind: 'tool', name: 'read', tokens: 10, active: true },
      { owner: 'po-read', source: 'extension', itemKind: 'skill', name: 'reading', tokens: 20, active: true },
      { owner: 'po-edit', source: 'extension', itemKind: 'tool', name: 'edit', tokens: 3, active: false },
    ],
  },
];

describe('visible context rows', () => {
  it('flattens expanded owners into individually keyed items and keeps single-item owners collapsed', () => {
    const rows = contextRows(groups, '', new Set());
    expect(rows.map((row) => row.kind)).toEqual(['group', 'owner', 'owner', 'item', 'item']);
    expect(new Set(rows.map((row) => row.key)).size).toBe(rows.length);
    const items = rows.filter((row) => row.kind === 'item');
    expect(items.map((row) => row.last)).toEqual([false, true]);
  });

  it('respects group and owner disclosure overrides', () => {
    expect(contextRows(groups, '', new Set(['preset:copilot']))).toHaveLength(1);
    expect(
      contextRows(groups, '', new Set(['preset:copilot/po-read'])).filter((row) => row.kind === 'item'),
    ).toHaveLength(0);
    expect(
      contextRows(groups, '', new Set(['preset:copilot/po-edit'])).filter((row) => row.kind === 'item'),
    ).toHaveLength(3);
  });

  it('search opens matching paths despite overrides without losing inactive entries', () => {
    const rows = contextRows(groups, ' EDIT ', new Set(['preset:copilot']));
    expect(rows.map((row) => row.kind)).toEqual(['group', 'owner', 'item']);
    expect(rows[2]).toMatchObject({ item: { name: 'edit', active: false } });
    expect(contextRows(groups, 'missing', new Set())).toEqual([]);
    expect(contextRows(groups, 'copilot', new Set()).filter((row) => row.kind === 'item')).toHaveLength(3);
  });

  it('keeps pending groups and projects a large owner without nesting an eager subtree', () => {
    expect(contextRows([{ ...groups[0]!, items: [], detail: 'Loading tools' }], '', new Set())[1]).toMatchObject({
      kind: 'pending',
      detail: 'Loading tools',
    });
    const large = {
      ...groups[0]!,
      items: Array.from({ length: 2000 }, (_, index) => ({
        ...groups[0]!.items[0]!,
        name: `tool-${index}`,
      })),
    };
    const rows = contextRows([large], '', new Set());
    expect(rows).toHaveLength(2002);
    expect(rows.at(-1)).toMatchObject({ kind: 'item', last: true, item: { name: 'tool-999' } });
    expect(rows).toContainEqual(expect.objectContaining({ key: 'preset:copilot/po-read/tool:tool-1999' }));
  });
});
