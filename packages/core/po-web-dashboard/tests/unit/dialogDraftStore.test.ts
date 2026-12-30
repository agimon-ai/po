import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, it } from 'vitest';

import type { DialogRequest } from '../../src/web/lib/sessionModel';
import { dialogDraftStore, updateDialogDraft, useDialogDraft } from '../../src/web/stores/dialogDraftStore';
import { sessionStoreFor } from '../../src/web/stores/sessionStore';

const dialog: DialogRequest = {
  id: 'answer',
  method: 'input',
  title: 'Input',
  message: '',
  placeholder: '',
  options: [],
  prefill: 'start',
};
function Draft({ sessionId }: { sessionId: string }) {
  const draft = useDialogDraft(sessionId, sessionStoreFor(sessionId).state.dialog);
  return createElement('span', null, `${draft.value}:${String(draft.cursor)}`);
}

beforeEach(() => {
  dialogDraftStore.setState(() => ({}));
  for (const id of ['one', 'two']) sessionStoreFor(id).setState((state) => ({ ...state, dialog }));
});

it('keeps a pending answer and selection across application mounts without sharing it with another session', () => {
  updateDialogDraft('one', dialog, { value: 'unfinished answer', cursor: 2 });
  for (let mount = 0; mount < 2; mount += 1)
    expect(renderToStaticMarkup(createElement(Draft, { sessionId: 'one' }))).toContain('unfinished answer:2');
  expect(renderToStaticMarkup(createElement(Draft, { sessionId: 'two' }))).toContain('start:0');
});

it('resets on a new request or prefill and refuses edits from an obsolete dialog', () => {
  updateDialogDraft('one', dialog, { value: 'old answer' });
  sessionStoreFor('one').setState((state) => ({ ...state, dialog: { ...dialog, prefill: 'revised' } }));
  updateDialogDraft('one', dialog, { value: 'stale event' });
  expect(renderToStaticMarkup(createElement(Draft, { sessionId: 'one' }))).toContain('revised:0');
  expect(dialogDraftStore.state.one?.value).toBe('old answer');
});
