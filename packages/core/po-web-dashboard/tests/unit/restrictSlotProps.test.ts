import type { SessionLiveStatus, WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { describe, expect, it, vi } from 'vitest';

import { restrictSlotPropsForChildTranscript } from '../../src/core/restrictSlotProps';

// Each new slot capability must receive an explicit security decision, even optional ones.
const policy = {
  homeInvoke: 'omit',
  homeRevision: 'omit',
  homeSnapshot: 'omit',
  toolInteraction: 'state',
  outbackVoiceMode: 'omit',
  outbackVoiceSessionName: 'omit',
  externalVoiceControls: 'omit',
  ownerLiveStatus: 'omit',
  resolveSessionLiveStatus: 'omit',
  renderChildConversation: 'omit',
  retargetTransientTab: 'omit',
  updateTransientTabLabel: 'omit',
  transcriptEntry: 'omit',
  sessionId: 'state',
  compacting: 'omit',
  surfaceVisible: 'state',
  canInteract: 'state',
  authGeneration: 'state',
  sessionReservationId: 'omit',
  holdSessionChannelTypes: 'omit',
  holdSessionChannels: 'omit',
  holdVoiceSession: 'omit',
  runNativeVoice: 'omit',
  openTab: 'stub',
  openConversation: 'omit',
  openDockFace: 'omit',
  openSession: 'omit',
  supportsSessionTransientTab: 'omit',
  supportsSessionDestination: 'omit',
  supportsSessionDockFace: 'omit',
  openHome: 'omit',
  startChat: 'omit',
  createAssistant: 'omit',
  listSessions: 'omit',
  openSettings: 'omit',
  openPage: 'omit',
  pageItemId: 'omit',
  pageTab: 'omit',
  poCloud: 'omit',
  workspaceId: 'omit',
  sessionApiTransport: 'omit',
  dashboardApi: 'omit',
  draftOwnerKey: 'omit',
  spaceTransport: 'omit',
  renderPageHeader: 'omit',
  pageHosts: 'omit',
  switchHostPage: 'omit',
  openSpaceItemInSession: 'omit',
  openWorkspace: 'omit',
  activePageId: 'omit',
  openTransientTab: 'stub',
  closeTransientTab: 'stub',
  setTransientTabSession: 'omit',
  setTabHeader: 'omit',
  dockHeader: 'omit',
  fileTabFor: 'stub',
  renderThread: 'stub',
  renderSessionActivity: 'omit',
  renderSessionTranscript: 'omit',
  renderStoryPreview: 'preview',
  renderFilePreview: 'preview',
  renderMcpApp: 'omit',
  nativeAuthor: 'omit',
  nativeSaveFile: 'omit',
  renderMediaPreview: 'preview',
  renderRunnerTerminal: 'omit',
  nativeRealtime: 'omit',
  nativeAudio: 'omit',
  appendComposerDraft: 'stub',
  handoffComposerDraft: 'omit',
  takeComposerDraft: 'omit',
  attachComposerContext: 'stub',
  attachComposerCapture: 'stub',
  submitCapture: 'omit',
  contextActionsFor: 'stub',
  sendSessionFrame: 'stub',
  renderSlot: 'stub',
  slotData: 'stub',
  children: 'omit',
  statuses: 'state',
  contextInventory: 'omit',
  activeModes: 'omit',
  registeredModes: 'omit',
  sessionContext: 'omit',
  newSession: 'omit',
  openOrgChart: 'omit',
  openActionTarget: 'omit',
  reviewTarget: 'omit',
  renderOrganizationChart: 'omit',
  organizationAvatarUrls: 'omit',
  homeProfiles: 'omit',
  openPersonalProfiles: 'omit',
  profileWorkspaces: 'omit',
} satisfies Record<keyof WebPluginSlotProps, 'omit' | 'stub' | 'preview' | 'state'>;

const options = { contentSessionId: 'child', source: { kind: 'session', sessionId: 'child' } } as const;
const status: SessionLiveStatus = {
  authorization: 'read-only',
  connection: 'connected',
  freshness: 'live',
  authGeneration: 'a',
};

describe('inspect-only tool capabilities', () => {
  it('walks every slot key and never exposes callbacks, action data, transports or nested parent renderers', () => {
    const mutate = vi.fn();
    const story = vi.fn();
    const authorSourceAction = vi.fn();
    const props = {
      ...Object.fromEntries(Object.keys(policy).map((key) => [key, mutate])),
      sessionId: 'owner',
      statuses: { owner: 'private' },
      canInteract: true,
      surfaceVisible: true,
      resolveSessionLiveStatus: () => status,
      renderStoryPreview: story,
      renderMediaPreview: vi.fn(),
      renderFilePreview: vi.fn(),
      slotData: () => [{ data: { authorSourceAction } }],
      renderTool: mutate,
      toolOutputs: mutate,
      toolActivity: mutate,
      futureCapability: mutate,
    } as unknown as WebPluginSlotProps;
    const restricted = restrictSlotPropsForChildTranscript(props, options);
    expect(restricted).toMatchObject({
      sessionId: 'child',
      canInteract: false,
      toolInteraction: 'inspect',
      statuses: {},
      authGeneration: 'a',
      surfaceVisible: true,
    });
    expect(restricted.statuses).toEqual({});
    for (const key of Object.keys(props)) {
      const field = key as keyof WebPluginSlotProps;
      const value = restricted[field];
      switch (policy[field]) {
        case 'preview':
          expect(value).toBeTypeOf('function');
          break;
        case 'state':
          break;
        case 'stub': {
          expect(value).not.toBe(props[field]);
          const result = (value as () => unknown)();
          if (field === 'slotData' || field === 'contextActionsFor') expect(result).toEqual([]);
          else expect(result == null).toBe(true);
          break;
        }
        default:
          expect(value, key).toBeUndefined();
      }
    }
    const preview = { key: 'k', title: 't', html: 'html' };
    void restricted.renderStoryPreview?.({ ...preview, onCapture: mutate, onInspectReady: mutate });
    expect(story).toHaveBeenCalledExactlyOnceWith(preview);
    expect(mutate).not.toHaveBeenCalled();
    expect(authorSourceAction).not.toHaveBeenCalled();
    expect(props.canInteract).toBe(true);
  });

  it('invalidates retained thread preview callbacks on revocation or a different auth generation', () => {
    let current = status;
    const preview = vi.fn();
    const props = {
      sessionId: 'owner',
      resolveSessionLiveStatus: () => current,
      renderFilePreview: preview,
    } as unknown as WebPluginSlotProps;
    const restricted = restrictSlotPropsForChildTranscript(props, {
      contentSessionId: 'owner',
      source: { kind: 'thread', threadId: 't' },
    });
    const request = { key: 'k', title: 't', html: 'html' };
    void restricted.renderFilePreview?.(request);
    current = { ...status, authorization: 'denied' };
    void restricted.renderFilePreview?.(request);
    current = { ...status, authGeneration: 'b' };
    void restricted.renderFilePreview?.(request);
    expect(preview).toHaveBeenCalledExactlyOnceWith(request);
  });
  it.each(['unknown', 'denied', 'interactive', 'read-only', 'cached-authorized'] as const)(
    'requires positive source authorization: %s',
    (authorization) => {
      const props = {
        sessionId: 'owner',
        ownerLiveStatus: status,
        resolveSessionLiveStatus: (id: string) => (id === 'child' ? { ...status, authorization } : undefined),
        renderFilePreview: vi.fn(),
        renderMediaPreview: vi.fn(),
        renderStoryPreview: vi.fn(),
      } as unknown as WebPluginSlotProps;
      const restricted = restrictSlotPropsForChildTranscript(props, options);
      const allowed = authorization !== 'unknown' && authorization !== 'denied';
      expect(Boolean(restricted.renderMediaPreview)).toBe(allowed);
      expect(Boolean(restricted.renderFilePreview)).toBe(allowed);
      expect(Boolean(restricted.renderStoryPreview)).toBe(allowed);
      expect(
        restrictSlotPropsForChildTranscript(props, { ...options, contentSessionId: 'owner' }).renderFilePreview,
      ).toBeUndefined();
      expect(
        restrictSlotPropsForChildTranscript({ ...props, resolveSessionLiveStatus: undefined }, options)
          .renderFilePreview,
      ).toBeUndefined();
    },
  );
});
