import type { SlotDeclaration, WebPluginSlotProps } from '@agimon-ai/po-core/native';
import type { TransientTab } from '@agimon-ai/po-core/web';

/**
 * Author's `author.open-source` slot, declared by duck type. A web plugin can't
 * import another feature package, so this mirrors po-style-system's local copy.
 */
interface AuthorSourceAction {
  version: 1;
  createTab(input: { sessionId: string; path: string }): TransientTab;
}

export const authorSourceActionSlot: SlotDeclaration<AuthorSourceAction> = {
  slot: 'author.open-source',
  parse(input) {
    if (typeof input !== 'object' || input === null) return null;
    const action = input as Partial<AuthorSourceAction>;
    return action.version === 1 && typeof action.createTab === 'function' ? (action as AuthorSourceAction) : null;
  },
};

/** Author's open action when the plugin contributes it for this session. */
export function authorSourceAction(props: WebPluginSlotProps): AuthorSourceAction | undefined {
  return props.sessionId !== null ? props.slotData?.(authorSourceActionSlot)?.[0]?.data : undefined;
}
