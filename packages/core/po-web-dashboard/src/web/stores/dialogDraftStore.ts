import { useStore } from '@tanstack/react-store';
import { Store } from '@tanstack/store';

import type { DialogRequest } from '../lib/sessionModel';
import { traceStore } from '../lib/uiTrace';
import { sessionStoreFor } from './sessionStore';

export interface DialogDraft {
  request: string;
  value: string;
  cursor: number;
}
export const dialogDraftStore = traceStore('dialogDrafts', new Store<Record<string, DialogDraft>>({}));

function requestKey(dialog: DialogRequest): string {
  return JSON.stringify([dialog.id, dialog.prefill ?? '']);
}

export function updateDialogDraft(
  sessionId: string | null,
  dialog: DialogRequest | null,
  update: Partial<Pick<DialogDraft, 'value' | 'cursor'>>,
): void {
  if (sessionId === null || dialog === null) return;
  const active = sessionStoreFor(sessionId).state.dialog;
  if (active === null || requestKey(active) !== requestKey(dialog)) return;
  const request = requestKey(dialog);
  dialogDraftStore.setState((state) => ({
    ...state,
    [sessionId]: {
      ...(state[sessionId]?.request === request
        ? state[sessionId]
        : { request, value: dialog.prefill ?? '', cursor: 0 }),
      ...update,
    },
  }));
}

export function useDialogDraft(
  sessionId: string | null,
  dialog: DialogRequest | null,
): Pick<DialogDraft, 'value' | 'cursor'> {
  const stored = useStore(dialogDraftStore, (state) => (sessionId === null ? undefined : state[sessionId]));
  return dialog !== null && stored?.request === requestKey(dialog)
    ? stored
    : { value: dialog?.prefill ?? '', cursor: 0 };
}
