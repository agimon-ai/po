import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { bindAccountRelay } from '../../src/web/lib/hostIdentity';
import { syncAccount } from '../../src/web/stores/accountStore';
import {
  composerStore,
  bindComposerActor,
  editMentions,
  setComposerDestination,
  takeComposerDraft,
  resetComposerStore,
  restoreComposerDrafts,
  saveComposerDrafts,
  updateComposerState,
} from '../../src/web/stores/composerStore';

const store = new Map<string, string>();
let throwOnWrite = false;

// The module reads window.sessionStorage, so that is what has to exist.
Object.defineProperty(globalThis, 'window', {
  value: {
    sessionStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (throwOnWrite) throw new Error('quota exceeded');
        store.set(key, value);
      },
      removeItem: (key: string) => store.delete(key),
    },
  },
  configurable: true,
});

beforeEach(() => {
  resetComposerStore();
  store.clear();
  bindComposerActor('s1', 'person', 3, 4);
  bindComposerActor('s2', 'person', 3, 4);
  throwOnWrite = false;
});

afterEach(() => {
  resetComposerStore();
  store.clear();
});

describe('composer drafts across an unasked-for reload', () => {
  it('carries unsent text and its caret back per session', () => {
    updateComposerState('s1', (state) => ({ ...state, draft: 'half a thought', caret: 6 }));
    updateComposerState('s2', (state) => ({ ...state, draft: 'another one', caret: 11 }));

    saveComposerDrafts();
    resetComposerStore();
    restoreComposerDrafts();

    expect(composerStore.state.s1).toMatchObject({ draft: 'half a thought', caret: 6 });
    expect(composerStore.state.s2).toMatchObject({ draft: 'another one', caret: 11 });
  });

  it('leaves attachments behind, because a base64 payload does not fit a quota', () => {
    updateComposerState('s1', (state) => ({
      ...state,
      draft: 'see the picture',
      caret: 3,
      attachments: [{ id: 'a1', kind: 'text', name: 'note.txt', size: 4, content: 'note' }],
    }));

    saveComposerDrafts();
    resetComposerStore();
    restoreComposerDrafts();

    expect(composerStore.state.s1).toMatchObject({ draft: 'see the picture', caret: 3 });
    expect(composerStore.state.s1?.attachments).toEqual([]);
  });

  it('forgets the save once it is restored, so a later reload starts clean', () => {
    updateComposerState('s1', (state) => ({ ...state, draft: 'once', caret: 4 }));
    saveComposerDrafts();

    resetComposerStore();
    restoreComposerDrafts();
    resetComposerStore();
    restoreComposerDrafts();

    expect(composerStore.state.s1).toBeUndefined();
  });

  it('stores nothing when every composer is empty', () => {
    updateComposerState('s1', (state) => ({ ...state, draft: '', caret: 0 }));

    saveComposerDrafts();

    expect(store.size).toBe(0);
  });

  it('clears a previous save when the drafts are emptied', () => {
    updateComposerState('s1', (state) => ({ ...state, draft: 'typed', caret: 5 }));
    saveComposerDrafts();
    updateComposerState('s1', (state) => ({ ...state, draft: '', caret: 0 }));

    saveComposerDrafts();

    expect(store.size).toBe(0);
  });

  it('keeps the reload going when storage refuses the write', () => {
    updateComposerState('s1', (state) => ({ ...state, draft: 'lost but harmless', caret: 4 }));
    throwOnWrite = true;

    expect(() => saveComposerDrafts()).not.toThrow();
  });

  it('ignores a payload that is not the shape it wrote', () => {
    store.set('po:composer-drafts', 'not json at all');
    expect(() => restoreComposerDrafts()).not.toThrow();
    expect(composerStore.state.s1).toBeUndefined();

    store.set('po:composer-drafts', JSON.stringify(['an', 'array']));
    restoreComposerDrafts();
    expect(composerStore.state.s1).toBeUndefined();

    store.set('po:composer-drafts', JSON.stringify({ s1: { draft: '', caret: 0 } }));
    restoreComposerDrafts();
    expect(composerStore.state.s1).toBeUndefined();

    store.set('po:composer-drafts', JSON.stringify({ s1: { draft: 'text', caret: 'nope' } }));
    restoreComposerDrafts();
    expect(composerStore.state.s1).toBeUndefined();

    store.set('po:composer-drafts', JSON.stringify({ s1: null }));
    restoreComposerDrafts();
    expect(composerStore.state.s1).toBeUndefined();
  });

  it('clamps a caret that no longer fits the text it was saved with', () => {
    updateComposerState('s1', (state) => ({ ...state, draft: 'short', caret: 900 }));
    saveComposerDrafts();
    resetComposerStore();

    restoreComposerDrafts();

    expect(composerStore.state.s1).toMatchObject({ draft: 'short', caret: 5 });
  });

  it('restores nothing when there was no save', () => {
    restoreComposerDrafts();

    expect(composerStore.state).toEqual({});
  });
});

it('never exposes legacy or cross-account text, and protects the inactive buffer after reload', () => {
  store.set('po:composer-drafts', JSON.stringify({ s1: { draft: 'legacy', caret: 1 } }));
  restoreComposerDrafts();
  expect(composerStore.state.s1).toBeUndefined();
  updateComposerState('s1', (state) => ({ ...state, draft: 'assistant', pendingAttachments: 1 }));
  setComposerDestination('s1', 'people_only', 3, 4);
  expect(composerStore.state.s1).toMatchObject({ draft: '', pendingAttachments: 0 });
  updateComposerState('s1', (state) => ({ ...state, draft: 'private' }));
  saveComposerDrafts();
  expect(JSON.parse(store.get('po:composer-drafts')!)[0]).toMatchObject({
    schemaVersion: 2,
    accountKey: { userId: 'person', orgId: null },
    destination: 'people_only',
    audienceRevision: 3,
    participationRevision: 4,
    clientRequestId: expect.stringMatching(/^[a-f0-9]{8}-[a-f0-9]{4}-7...-[89ab]...-[a-f0-9]{12}$/u),
  });
  resetComposerStore();
  restoreComposerDrafts();
  expect(takeComposerDraft('s1')).toBe('');
  expect(composerStore.state.s1?.draft).toBe('private');
  setComposerDestination('s1', 'assistant', 3, 4);
  expect(takeComposerDraft('s1')).toBe('assistant');
  saveComposerDrafts();
  bindComposerActor('s1', 'different');
  restoreComposerDrafts();
  expect(composerStore.state.s1).toBeUndefined();
});
it('only keeps selected mentions across edits, destinations and reload', () => {
  const recipientId = JSON.stringify(['org', 'one']);
  const draft = '@Sam ';
  updateComposerState('s1', (s) => ({
    ...s,
    draft,
    mentions: editMentions(s, draft, { start: 0, item: { insert: draft, recipientId } }),
  }));
  updateComposerState('s1', (s) => ({ ...s, draft: 'Hi ' + s.draft }));
  expect(takeComposerDraft('s1')).toBe('');
  setComposerDestination('s1', 'people_only', 3, 4);
  expect(composerStore.state.s1?.mentions).toBeUndefined();
  saveComposerDrafts();
  resetComposerStore();
  restoreComposerDrafts();
  setComposerDestination('s1', 'assistant', 3, 4);
  expect(composerStore.state.s1?.mentions).toEqual([{ start: 3, text: '@Sam', recipientId }]);
  updateComposerState('s1', (s) => ({ ...s, draft: 'Hi @Pat ' }));
  expect(composerStore.state.s1?.mentions).toBeUndefined();
});

it('requires a verified room for each persisted draft and rejects an unbound epoch', () => {
  updateComposerState('other', (state) => ({ ...state, draft: 'scratch' }));
  updateComposerState('s1', (state) => ({ ...state, draft: 'verified' }));
  saveComposerDrafts();
  const key = 'po:composer-drafts';
  const saved = JSON.parse(store.get(key)!);
  expect(saved).toHaveLength(1);
  expect(saved[0]).toMatchObject({ draft: 'verified', hostAuthOwnerEpoch: 0 });
  delete saved[0].hostAuthOwnerEpoch;
  store.set(key, JSON.stringify(saved));
  resetComposerStore();
  restoreComposerDrafts();
  expect(composerStore.state).toEqual({});
});

it('restores only a freshly bound relay room in the original account, team and link generation', () => {
  const host = '01234567-89ab-cdef-0123-456789abcdef';
  const id = host + '/s1';
  const acme = { issuer: 'https://example.com', userId: 'u', orgId: 'acme', generation: 1, grantEpoch: 'grant' };
  bindAccountRelay(host, acme);
  bindComposerActor(id, 'actor');
  updateComposerState(id, (state) => ({ ...state, draft: 'acme private' }));
  for (const change of [
    { orgId: 'other' },
    { generation: 2 },
    { issuer: 'https://other.com' },
    { userId: 'other' },
    { grantEpoch: 'next' },
  ]) {
    bindAccountRelay(host, { ...acme, ...change });
    bindComposerActor(id, 'actor');
    expect(composerStore.state[id]?.draft).toBeUndefined();
  }
  bindAccountRelay(host, null);
  bindComposerActor(id, 'actor');
  expect(composerStore.state[id]).toBeUndefined();
  bindAccountRelay(host, acme);
  expect(composerStore.state[id]).toBeUndefined();
  bindComposerActor(id, 'actor');
  expect(composerStore.state[id]?.draft).toBe('acme private');
  bindAccountRelay(host, null);
});

it('keeps voluntary Desktop team drafts separate until a live room is rebound', () => {
  function select(org: string) {
    const account = { signedIn: true, email: 'user@example.com', issuer: 'https://example.com', org };
    syncAccount({ checked: true, status: account, account });
  }
  try {
    select('acme');
    bindComposerActor('s1', 'actor');
    updateComposerState('s1', (state) => ({ ...state, draft: 'acme only' }));
    select('other');
    bindComposerActor('s1', 'actor');
    expect(composerStore.state.s1).toBeUndefined();
    select('acme');
    expect(composerStore.state.s1).toBeUndefined();
    bindComposerActor('s1', 'actor');
    expect(composerStore.state.s1?.draft).toBe('acme only');
  } finally {
    syncAccount({ checked: true, status: { signedIn: false } });
  }
});
