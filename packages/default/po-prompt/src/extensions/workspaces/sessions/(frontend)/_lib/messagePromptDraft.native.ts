import { defineHostStore, type UserMessageActionRunContext } from '@agimon-ai/po-core/native';

import type { PromptDialogRequest } from './messagePromptDraft';
import type { DraftState } from './promptsActions';

/**
 * The phone's copy of messagePromptDraft: the same request pipe, built on the
 * native contract so the phone bundle never loads the web one. Keep the two in step.
 */

type PromptDialogListener = (request: PromptDialogRequest) => void;

const promptDialogRequest = defineHostStore<PromptDialogRequest | undefined>(undefined);

export function requestMessagePromptDraft(context: UserMessageActionRunContext): void {
  const draft: DraftState = { name: '', text: context.text, original: '' };
  promptDialogRequest.update(() => ({ draft }));
}

export function subscribePromptDialogRequest(listener: PromptDialogListener): () => void {
  const deliver = (): void => {
    const request = promptDialogRequest.store.state;
    if (!request) return;
    promptDialogRequest.reset();
    listener(request);
  };
  const subscription = promptDialogRequest.store.subscribe(deliver);
  deliver();
  return () => subscription.unsubscribe();
}
