import { isReadAuthorized, type ChildConversationSpec, type WebPluginSlotProps } from '@agimon-ai/po-core/web';

/**
 * Host capability policy, not a JS sandbox. Do not spread incoming props: even
 * slot data can carry actions. Build nested tool callbacks from this result,
 * never from the parent's renderTool/toolOutputs/toolActivity closures. Providers
 * with direct API access must supply a static inspect view. Copy is host-owned.
 */
export function restrictSlotPropsForChildTranscript(
  props: WebPluginSlotProps,
  { contentSessionId, source }: { contentSessionId: string; source: ChildConversationSpec['source'] },
): WebPluginSlotProps {
  const readStatus = () =>
    props.resolveSessionLiveStatus
      ? props.resolveSessionLiveStatus(contentSessionId)
      : props.sessionId === contentSessionId
        ? props.ownerLiveStatus
        : undefined;
  const status = readStatus();
  const generation = status?.authGeneration;
  const readable = isReadAuthorized(status) && (source.kind === 'thread' || source.sessionId === contentSessionId);
  const stillReadable = () => {
    const current = readStatus();
    return isReadAuthorized(current) && generation === current?.authGeneration;
  };
  return {
    sessionId: contentSessionId,
    toolInteraction: 'inspect',
    canInteract: false,
    statuses: readable && props.sessionId === contentSessionId ? props.statuses : {},
    authGeneration: status?.authGeneration,
    surfaceVisible: props.surfaceVisible,
    renderMediaPreview:
      readable && props.renderMediaPreview
        ? ({ key, data, mimeType, title, path }) =>
            stillReadable() ? props.renderMediaPreview?.({ key, data, mimeType, title, path }) : null
        : undefined,
    renderFilePreview:
      readable && props.renderFilePreview
        ? ({ key, html, title }) => (stillReadable() ? props.renderFilePreview?.({ key, html, title }) : null)
        : undefined,
    renderStoryPreview:
      readable && props.renderStoryPreview
        ? ({ key, html, title }) => (stillReadable() ? props.renderStoryPreview?.({ key, html, title }) : null)
        : undefined,
    openTab: () => {},
    openTransientTab: () => {},
    closeTransientTab: () => {},
    fileTabFor: () => undefined,
    renderThread: () => null,
    appendComposerDraft: () => {},
    attachComposerContext: () => {},
    attachComposerCapture: () => {},
    contextActionsFor: () => [],
    sendSessionFrame: () => {},
    renderSlot: () => null,
    // No current slot declaration guarantees action-free data.
    slotData: () => [],
  };
}
