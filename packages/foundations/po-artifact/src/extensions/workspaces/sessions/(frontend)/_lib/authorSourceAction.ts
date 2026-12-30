import type { SlotDeclaration, TransientTab, WebPluginSlotProps } from '@agimon-ai/po-core/web';

/**
 * Author's `author.open-source` slot, declared by duck type. A web plugin can't
 * import another feature package, so this mirrors po-browse's local copy.
 */
interface AuthorSourceAction {
  version: 1;
  createTab(input: { sessionId: string; path: string }): TransientTab;
  createCanvasTab?(
    input: { sessionId: string; path: string },
    slotData: WebPluginSlotProps['slotData'],
  ): TransientTab | undefined;
  watchFocusedPath?: (sessionId: string, onChange: (path: string | undefined) => void) => () => void;
}

export const authorSourceActionSlot: SlotDeclaration<AuthorSourceAction> = {
  slot: 'author.open-source',
  parse(input) {
    if (typeof input !== 'object' || input === null) return null;
    const action = input as Partial<AuthorSourceAction>;
    if (action.createCanvasTab !== undefined && typeof action.createCanvasTab !== 'function') return null;
    if (action.watchFocusedPath !== undefined && typeof action.watchFocusedPath !== 'function') return null;
    return action.version === 1 && typeof action.createTab === 'function' ? (action as AuthorSourceAction) : null;
  },
};

/** Author's open action when the installed plugin contributes it. */
export function authorSourceAction(
  props: Pick<WebPluginSlotProps, 'sessionId'> & Partial<Pick<WebPluginSlotProps, 'slotData'>>,
): AuthorSourceAction | undefined {
  return props.sessionId !== null ? props.slotData?.(authorSourceActionSlot)?.[0]?.data : undefined;
}
