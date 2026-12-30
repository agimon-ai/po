import {
  enqueueOfflinePrompt,
  offlineOutboxStore,
  purgeAllOutbox,
  qualifyHostId,
  replaceOutboxItem,
  resolveReplacementConflict,
  setOutboxAccount,
  setOutboxRoom,
  undoOutboxReplacement,
} from '@agimon-ai/po-web-dashboard/core';
import { Store } from '@tanstack/store';
import { afterEach, it, expect, vi } from 'vitest';

import { nativeReplacementOwner } from '../src/components/NativeReplacement';
vi.mock('react-native', () => ({ Text: 'Text', View: 'View' }));
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({}) } }));
vi.mock('@agimon-ai/po-native-components', () => ({ Button: 'Button', InfoStrip: 'InfoStrip', fontOf: () => '' }));
const authority = '22222222-2222-4222-8222-222222222222';
const sessionId = qualifyHostId(authority, 'session');
afterEach(async () => {
  await purgeAllOutbox();
});
it.each(['undo', 'restore-original', 'keep-draft'] as const)(
  'native outbox %s keeps session drafts isolated',
  async (choice) => {
    setOutboxAccount(authority, { userId: 'person', orgId: null });
    setOutboxRoom(authority, sessionId, null, 0, 0);
    const result = await enqueueOfflinePrompt({
      authority,
      sessionId,
      message: 'original',
    });
    if (!result.ok) throw new Error(result.error);
    const drafts = new Store<Record<string, string>>({ other: 'untouched', [sessionId]: '' });
    const owner = nativeReplacementOwner(sessionId, drafts)!;
    const close = owner.mount();
    expect(owner.read({ ...result.item, sessionId: 'another' })).toBeNull();
    const record = await replaceOutboxItem(result.item.clientRequestId, owner);
    expect(record).not.toBeNull();
    expect(drafts.state[sessionId]).toBe('original');
    if (choice === 'undo') {
      expect(await undoOutboxReplacement(record!, owner)).toBe(true);
      expect(drafts.state[sessionId]).toBe('');
    } else {
      drafts.setState((s) => ({ ...s, [sessionId]: 'edited' }));
      expect(await undoOutboxReplacement(record!, owner)).toBe(false);
      expect(await resolveReplacementConflict(record!, owner, choice)).toBe(true);
      expect(drafts.state[sessionId]).toBe('edited');
    }
    expect(offlineOutboxStore.state).toEqual(choice === 'keep-draft' ? [] : [result.item]);
    expect(drafts.state.other).toBe('untouched');
    close();
    expect(owner.read(result.item)).toBeNull();
  },
);
