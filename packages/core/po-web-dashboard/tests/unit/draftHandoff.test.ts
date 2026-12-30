import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { handoffDraft } from '../../src/web/lib/draftHandoff';
import { focusDraft, registerPromptInput } from '../../src/web/lib/promptFocus';
import {
  appendComposerDraft,
  composerStore,
  resetComposerStore,
  updateComposerState,
} from '../../src/web/stores/composerStore';

describe('unsent composer handoff', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetComposerStore();
  });
  afterEach(() => {
    vi.runAllTimers();
    vi.useRealTimers();
    registerPromptInput(null);
  });

  it('preserves the draft and attachments, reveals once and waits for the originating input', () => {
    const attachment = { id: 'a1', kind: 'text' as const, name: 'notes.txt', size: 5, content: 'notes' };
    updateComposerState('s1', (state) => ({ ...state, draft: 'first', attachments: [attachment] }));
    const reveal = vi.fn(() => expect(composerStore.state.s1?.draft).toBe('first follow up'));
    const host = {
      eligible: () => true,
      append: (text: string) => appendComposerDraft('s1', text),
      reveal,
      focus: () => focusDraft('s1'),
    };
    handoffDraft('s1', 'follow up', host);
    vi.advanceTimersToNextTimer();
    handoffDraft('s1', 'follow up', host);
    const input = {
      value: 'first follow up',
      focus: vi.fn(),
      setSelectionRange: vi.fn(),
      closest: () => null,
      ownerDocument: {},
    };
    Object.assign(input.ownerDocument, { activeElement: input });
    registerPromptInput(input as unknown as HTMLTextAreaElement, 's2');
    vi.advanceTimersToNextTimer();
    expect(input.focus).not.toHaveBeenCalled();
    registerPromptInput(input as unknown as HTMLTextAreaElement, 's1');
    vi.runAllTimers();
    expect(input.focus).toHaveBeenCalledOnce();
    expect(reveal).toHaveBeenCalledOnce();
    expect(composerStore.state.s1).toMatchObject({ draft: 'first follow up', attachments: [attachment] });
  });

  it('rejects blank or ineligible drafts and cancels deferred focus after a session switch', () => {
    let active = false;
    const host = { eligible: () => active, append: vi.fn(), reveal: vi.fn(), focus: vi.fn(() => true) };
    handoffDraft('s1', 'blocked', host);
    active = true;
    handoffDraft('s1', '  ', host);
    handoffDraft('s1', 'ok', host);
    active = false;
    vi.runAllTimers();
    expect(host.append.mock.calls).toEqual([['ok']]);
    expect(host.reveal).toHaveBeenCalledOnce();
    expect(host.focus).not.toHaveBeenCalled();
  });
});
