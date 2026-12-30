import { t } from '@agimon-ai/po-core/native';
import type { ComposerCapture, TransientTab, WebPluginContextItem, WebPluginSlotProps } from '@agimon-ai/po-core/web';
import {
  closeTransientTab,
  openTransientTab,
  pluginSlotProps,
  holdSessionChannels,
  retargetTransientTab,
  updateTransientTabLabel,
  holdSessionChannelTypes,
  holdVoiceSession,
  sessionModes,
  validateComposerCapture,
} from '@agimon-ai/po-web-dashboard/core';

const noop = () => {};
const MAX_CONTEXT_BYTES = 100 * 1024;

/** Capabilities bound to the session owner, never the currently focused detail. */
export type NativeSlotHost = Partial<
  Pick<
    WebPluginSlotProps,
    | 'runNativeVoice'
    | 'nativeAudio'
    | 'nativeRealtime'
    | 'renderMediaPreview'
    | 'nativeSaveFile'
    | 'nativeAuthor'
    | 'renderStoryPreview'
    | 'renderFilePreview'
    | 'renderMcpApp'
    | 'renderRunnerTerminal'
    | 'attachComposerCapture'
    | 'submitCapture'
    | 'openSession'
    | 'supportsSessionDestination'
    | 'supportsSessionDockFace'
    | 'openHome'
    | 'openPage'
    | 'openWorkspace'
    | 'openTransientTab'
    | 'closeTransientTab'
    | 'setTransientTabSession'
    | 'attachComposerContext'
    | 'openSettings'
    | 'ownerLiveStatus'
    | 'resolveSessionLiveStatus'
    | 'holdSessionChannels'
    | 'renderChildConversation'
    | 'retargetTransientTab'
    | 'updateTransientTabLabel'
    | 'renderThread'
    | 'renderSessionTranscript'
    | 'transcriptEntry'
    | 'renderSessionActivity'
    | 'takeComposerDraft'
    | 'listSessions'
    | 'dashboardApi'
    | 'canInteract'
    | 'authGeneration'
    | 'surfaceVisible'
  >
>;

/**
 * Reuses the DOM-free host props for nested fills, typed slot data and source-bound actions. A null
 * session is a host surface (Settings, first-run setup): its default tab actions only move focus.
 */
export function nativeSlotProps(
  sessionId: string | null,
  statuses: Readonly<Record<string, string>>,
  openTab: (tabId: string | null) => void,
  appendComposerDraft: (text: string) => void = noop,
  host: NativeSlotHost = {},
): WebPluginSlotProps {
  const props = pluginSlotProps(
    sessionId,
    openTab,
    statuses,
    {
      open:
        host.openTransientTab ??
        ((tab) => {
          if (sessionId !== null) openTransientTab(sessionId, tab);
          openTab(tab.id);
        }),
      close:
        host.closeTransientTab ??
        ((tabId) => {
          if (sessionId !== null) closeTransientTab(sessionId, tabId);
          openTab(null);
        }),
    },
    appendComposerDraft,
    host.attachComposerContext ?? noop,
  );
  props.activeModes = sessionModes.active(sessionId);
  props.holdSessionChannels = holdSessionChannels;
  if (sessionId !== null) {
    props.retargetTransientTab = (id, patch) => retargetTransientTab(sessionId, id, patch);
    props.updateTransientTabLabel = (id, label) => updateTransientTabLabel(sessionId, id, label);
  }
  props.holdSessionChannelTypes = holdSessionChannelTypes;
  props.holdVoiceSession = holdVoiceSession;
  return Object.assign(props, host);
}

/** Invalid or throwing plugin context never prevents sending, and slash actions stay unchanged. */
export function nativeComposerMessage(
  text: string,
  sessionId: string,
  items: readonly WebPluginContextItem[],
  read?: TransientTab['composerContext'],
): string {
  if (text.trim().startsWith('/')) return text;
  let context: WebPluginContextItem | undefined;
  try {
    context = read?.(sessionId);
  } catch {
    context = undefined; // A failed optional context read sends the person's message unchanged.
  }
  const valid = [...items, ...(context ? [context] : [])].filter(
    (item) =>
      item !== null &&
      typeof item === 'object' &&
      [item.kind, item.source, item.id, item.label, item.content].every(
        (value) => typeof value === 'string' && value.trim() !== '',
      ) &&
      new TextEncoder().encode(item.content).byteLength <= MAX_CONTEXT_BYTES,
  );
  return [
    text,
    ...valid.map(
      (item) =>
        `Referenced context "${item.label
          .trim()
          .replace(/[\r\n]+/g, ' ')
          .slice(0, 200)}":\n\n${item.content.trim()}`,
    ),
  ].join('\n\n');
}

/** Clipboard pastes follow attachment limits, as on web: the 10 MB image cap applies but not the capture pixel cap. */
export const PASTED_IMAGE_SOURCE = 'clipboard';
/** Photos picked from the library are attachments too, under the same limits as pastes. */
export const PICKED_IMAGE_SOURCE = 'photos';
export const UPLOADED_FILE_SOURCE = 'upload';

/** A file stored on the host, worded as web's attachmentPrompt words it, so a tool can be handed its path. */
export function uploadedFileContext(
  name: string,
  file: { path: string; mimeType: string; size: number },
): WebPluginContextItem {
  const label = name.replace(/[\r\n]/g, ' ').slice(0, 200);
  return {
    kind: 'file',
    source: UPLOADED_FILE_SOURCE,
    id: file.path,
    label,
    content: `Attached file "${label}" (${file.mimeType}, ${String(file.size)} bytes) saved at ${file.path}. To send it to a tool's file parameter, pass {"path": ${JSON.stringify(file.path)}}.`,
  };
}

/** A capture is staged atomically with its context, without touching transport or draft. */
export function stageNativeCapture(
  captures: readonly ComposerCapture[],
  contexts: readonly WebPluginContextItem[],
  capture: ComposerCapture,
): ComposerCapture[] {
  const attached = capture.context.source === PASTED_IMAGE_SOURCE || capture.context.source === PICKED_IMAGE_SOURCE;
  if (!attached) validateComposerCapture(capture);
  else if (capture.data.length > Math.ceil((10 * 1024 * 1024) / 3) * 4) {
    throw new Error(t('nativeDashboard.capture.imageTooLarge', 'The image is over the 10 MB limit.'));
  }
  const staged = [...captures, capture];
  const imageBytes = staged.reduce(
    (total, item) =>
      total + (item.data.length * 3) / 4 - (item.data.endsWith('==') ? 2 : item.data.endsWith('=') ? 1 : 0),
    0,
  );
  const textBytes = [...contexts, ...staged.map((item) => item.context)].reduce(
    (total, item) => total + new TextEncoder().encode(item.content).byteLength,
    0,
  );
  if (staged.length * 2 + contexts.length > 8 || imageBytes > 20 * 1024 * 1024 || textBytes > 200 * 1024) {
    throw new Error(t('nativeDashboard.capture.overBudget', 'Capture exceeds the attachment budget.'));
  }
  return staged;
}
