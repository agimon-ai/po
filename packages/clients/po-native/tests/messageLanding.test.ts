import { PoSessionHistoryContract, type ProtocolClient } from '@agimon-ai/po-core/sessionProtocol';
import { expect, it, vi } from 'vitest';

import { messageAttention } from '../src/screens/homeModel';
import { lookupTap } from '../src/services/messageLanding';
import { trustedSessionTap } from '../src/services/sessionTap';

it.each([
  ['assistant', false],
  ['people_only', false],
  ['assistant', true],
  ['people_only', true],
] as const)(
  'resolves a trusted %s tap past six pages without leaking bodies into the tap (revoked: %s)',
  async (journal, revoked) => {
    let active = true;
    const target = trustedSessionTap(
      { hostRef: 'cloud', sessionId: 's', refKind: 'message', refId: 'original', body: 'secret' },
      (id) => id === 'cloud',
    )!;
    expect(target).not.toHaveProperty('body');
    const lookupMessageWindow = vi.fn(async (args: { journal: string }) => ({
      journal: args.journal,
      eventIds: args.journal === journal ? [journal === 'assistant' ? 'placed' : 'original'] : [],
    }));
    const readPeopleJournalPage = vi.fn(async ({ beforeSequence }: { beforeSequence?: number }) => {
      const sequence = (beforeSequence ?? 8) - 1;
      if (sequence === 1 && revoked) active = false;
      return {
        events: [
          { sequence, eventId: sequence === 1 ? 'original' : 'other', body: sequence === 1 ? 'secret' : 'wrong' },
        ],
      };
    });
    const readTranscriptItems = vi.fn(async ({ cursor }: { cursor?: string }) => {
      const page = Number(cursor ?? 7);
      if (page === 1 && revoked) active = false;
      return {
        olderCursor: page > 1 ? String(page - 1) : null,
        items: [
          {
            kind: 'entry',
            entry: {
              type: 'message',
              id: page === 1 ? 'placed' : 'other',
              message: { role: 'custom', customType: 'po-input', content: page === 1 ? 'exact' : 'wrong' },
            },
          },
        ],
      };
    });
    const release = vi.fn();
    const get = vi.fn(async (contract: unknown) =>
      contract === PoSessionHistoryContract
        ? { readTranscriptItems, release }
        : { lookupMessageWindow, readPeopleJournalPage, release },
    );
    const value = await lookupTap(
      { client: { get } as unknown as ProtocolClient, localId: target.sessionId },
      target.refId!,
      () => active,
    );
    expect(value).toEqual(revoked ? 'unavailable' : { journal, text: journal === 'assistant' ? 'exact' : 'secret' });
    expect(lookupMessageWindow).toHaveBeenCalledWith({ journal, eventId: 'original', limit: 1 });
    expect(readPeopleJournalPage).toHaveBeenCalledTimes(journal === 'people_only' ? 7 : 0);
    expect(readTranscriptItems).toHaveBeenCalledTimes(journal === 'assistant' ? 7 : 0);
    expect(release).toHaveBeenCalledTimes(journal === 'assistant' ? 2 : 1);
  },
);

it.each([
  ['forbidden', 'unavailable'],
  ['access_revoked', 'unavailable'],
  ['offline', 'retry'],
])('handles %s without fetching bodies', async (code, state) => {
  const ref = { lookupMessageWindow: vi.fn().mockRejectedValue({ code }), release: vi.fn() };
  const client = { get: async () => ref } as unknown as ProtocolClient;
  expect(await lookupTap({ client, localId: 's' }, 'id', () => true)).toBe(state);
  expect(ref.lookupMessageWindow).toHaveBeenCalledTimes(1);
  expect(ref.release).toHaveBeenCalledTimes(1);
});

it('counts only messages from sessions in scope and flags partial coverage', () => {
  const summary = {
    hostMode: 'cloud' as const,
    activeActorIds: [],
    presentActorIds: [],
    attention: [
      { kind: 'mention' as const, mentionId: 'mention', messageId: 'message', createdAt: 1 },
      { kind: 'reply' as const, mentionId: 'reply', messageId: 'reply', createdAt: 2 },
    ],
  };
  const attention = messageAttention(
    ['a/s', 'b/s'].map((id) => ({ id, entry: { summary: { name: 'Design' } } })),
    new Map([
      ['a/s', summary],
      ['other/s', summary],
    ]),
  );
  expect(attention).toMatchObject({ mentions: 1, replies: 1, partial: true, shared: true });
  expect(attention.rows.map((row) => [row.sessionId, row.messageId])).toEqual([
    ['a/s', 'reply'],
    ['a/s', 'message'],
  ]);
});
