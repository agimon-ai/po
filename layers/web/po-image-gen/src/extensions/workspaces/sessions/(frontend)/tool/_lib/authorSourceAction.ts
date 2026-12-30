import type { SlotDeclaration, TransientTab, WebPluginSlotProps, t as Translate } from '@agimon-ai/po-core/web';

import { api } from '../../../../../../../generated/client';

/** Optional Author contract, kept local so this feature has no private feature imports. */
interface AuthorSourceAction {
  version: 1;
  createTab(input: { sessionId: string; path: string }): TransientTab;
}

export const authorSourceActionSlot = {
  slot: 'author.open-source',
  parse(input) {
    if (typeof input !== 'object' || input === null) return null;
    const action = input as Partial<AuthorSourceAction>;
    return action.version === 1 && typeof action.createTab === 'function' ? (action as AuthorSourceAction) : null;
  },
} satisfies SlotDeclaration<AuthorSourceAction>;

export function authorSourceAction(props: WebPluginSlotProps): AuthorSourceAction | undefined {
  return props.sessionId !== null ? props.slotData?.(authorSourceActionSlot)?.[0]?.data : undefined;
}

export async function promotedImageTab(
  author: AuthorSourceAction,
  sessionId: string,
  id: string,
  signal: AbortSignal,
  t: typeof Translate,
): Promise<TransientTab> {
  signal.throwIfAborted();
  const response = await api.session(sessionId).promoteImage({ body: { id }, signal });
  signal.throwIfAborted();
  if (!response.ok)
    throw new Error(response.error || t('imageGen.cannotCopy', 'Image could not be copied. Click the image to retry.'));
  if (
    response.data.sessionId !== sessionId ||
    !/^artifact:generated-images\/[A-Za-z0-9_-]+\.png$/u.test(response.data.path)
  )
    throw new Error(t('imageGen.invalidLocation', 'Invalid promoted image location. Click the image to retry.'));
  return author.createTab({ sessionId, path: response.data.path });
}
