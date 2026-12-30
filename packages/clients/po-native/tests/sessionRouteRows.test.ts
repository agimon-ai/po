import { applySessionsSnapshot, sessionsStore } from '@agimon-ai/po-web-dashboard/core';
import type { SessionSummary } from '@agimon-ai/po-web-dashboard/types';
import { Store } from '@tanstack/store';
import { act, createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// Real React and the real session stores, so the test sees which props the transcript rows would receive again.
const HOST = '11111111-1111-4111-8111-111111111111';
const SESSION = HOST + '/s1';
const seen = vi.hoisted(() => ({ screens: [] as Record<string, unknown>[], visible: true, openSession: () => {} }));
const none = vi.hoisted(() => () => null);

vi.mock('react-native', () => ({
  Alert: { alert: vi.fn() },
  Linking: { openURL: vi.fn() },
  Pressable: none,
  Text: none,
  View: ({ children }: { children?: ReactNode }) => children,
}));
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({ headerStatus: () => ({}) }) } }));
vi.mock('react-native-keyboard-controller', () => ({
  KeyboardAvoidingView: ({ children }: { children?: ReactNode }) => children,
}));
vi.mock('@react-navigation/elements', () => ({ useHeaderHeight: () => 0 }));
vi.mock('@react-navigation/native', () => ({ useFocusEffect: () => undefined, useIsFocused: () => true }));
vi.mock('@react-navigation/native-stack', () => ({
  createNativeStackNavigator: () => ({
    Navigator: ({ children }: { children: ReactNode }) => children,
    Screen: ({ name, children }: { name: string; children: (props: unknown) => ReactNode }) =>
      name === 'Conversation' ? children({ navigation: { popToTop: () => undefined } }) : null,
  }),
}));
vi.mock('@agimon-ai/po-native-components', () => ({
  ActivityIcon: none,
  Button: none,
  ChevronRightIcon: none,
  CountBadge: none,
  EmptyState: none,
  fontOf: () => '',
  LiveDuration: none,
  ReferenceChip: none,
  Sheet: none,
  SheetContent: none,
  SheetHeader: none,
  SheetTitle: none,
  yieldSheets: () => undefined,
}));
vi.mock('@agimon-ai/po-native-dashboard', async () => ({
  ...(await import('../../../core/po-native-dashboard/src/components/slotProps')),
  ChildConversationScreen: none,
  childTranscriptIdentity: () => ({}),
  createTranscriptNavigation: () => ({
    bridge: undefined,
    cancel: () => undefined,
    revealMessage: () => undefined,
    revealRequest: async () => false,
    setActive: () => undefined,
  }),
  NativeTranscript: none,
  SessionScreen: (props: Record<string, unknown>) => {
    seen.screens.push(props);
    return null;
  },
}));
vi.mock('../src/components/ActivityPendingGroups', () => ({ refreshActivityGroup: () => undefined }));
vi.mock('../src/components/ActivitySheet', () => ({ ActivitySheet: none, useActivityBusy: () => 0 }));
vi.mock('../src/components/homeApps', () => ({ homePageRoute: () => ({}) }));
vi.mock('../src/components/richActivity/AuthorMediaHost', () => ({}));
vi.mock('../src/components/richActivity/createRichActivityRenderers', () => ({
  createRichActivityRenderers: () => ({}),
  nativeSaveFile: () => undefined,
}));
vi.mock('../src/components/richActivity/ImageViewer', () => ({ ImageViewer: none }));
vi.mock('../src/components/richActivity/McpAppView', () => ({ McpAppView: none }));
vi.mock('../src/components/richActivity/NativeAuthorCaptureSurface', () => ({ NativeAuthorCaptureSurface: none }));
vi.mock('../src/components/richActivity/NativeAuthorHtmlView', () => ({ NativeAuthorHtmlView: none }));
vi.mock('../src/components/RoleBadge', () => ({ RoleBadge: none }));
vi.mock('../src/components/SessionOptionsSheet', () => ({ SessionOptionsSheet: none }));
vi.mock('../src/components/tabHeader', async () => ({
  TabHeaderContext: (await import('react')).createContext(undefined),
}));
vi.mock('../src/screens/HostedOnboarding', () => ({ FirstSessionWelcome: none }));
vi.mock('../src/screens/MessageLanding', () => ({ MessageLanding: none }));
vi.mock('../src/services/accountClient', async () => ({
  accountGeneration: new (await import('@tanstack/store')).Store(0),
}));
vi.mock('../src/services/apiTransport', () => ({
  apiTransportForHost: () => () => undefined,
  transportForHost: () => () => undefined,
}));
vi.mock('../src/services/hostActions', () => ({ uploadSessionAttachment: none }));
vi.mock('../src/services/nativeAuthorDrafts', () => ({}));
vi.mock('../src/services/nativeComposerDrafts', () => ({}));
vi.mock('../src/services/nativePush', () => ({ setNativeVisibleTarget: () => undefined }));
vi.mock('../src/services/nativeRealtime', () => ({}));
vi.mock('../src/services/nativeVoice', () => ({}));
vi.mock('../src/services/sessionRuntime', () => ({}));
vi.mock('../src/services/sessionRuntime/savedPrompt', () => ({}));
vi.mock('../src/app/activityLoads', () => ({ useActivityLoad: () => undefined }));
vi.mock('../src/app/ChildConversationChrome', () => ({ ChildConversationChrome: none }));
vi.mock('../src/app/firstSteps', async () => ({
  firstSessionWelcomeStore: new (await import('@tanstack/store')).Store(null),
}));
vi.mock('../src/app/crew', () => ({ crewArt: () => ({ name: 'Po' }), crewFace: () => undefined }));
vi.mock('../src/app/nativeTemplate', () => ({
  bundledNativeTemplateScreen: () => undefined,
  NativeTemplateBoundary: ({ children }: { children: ReactNode }) => children,
  useNativeTemplateScreen: () => undefined,
}));
vi.mock('../src/app/sessionAvatars', () => ({ useSessionAvatars: () => ({}) }));
vi.mock('../src/app/SessionHeaderAvatar', () => ({ SessionHeaderAvatar: none }));
vi.mock('../src/app/sessionOrganizationLinks', () => ({ sessionOrganizationLinks: () => ({}) }));
vi.mock('../src/app/useNativeCollaboration', () => ({ useNativeCollaboration: () => undefined }));
vi.mock('../src/app/routes/shared', async () => {
  const { sessionsStore: sessions } = await import('@agimon-ai/po-web-dashboard/core');
  return {
    nativeStatus: (id: string) => ({
      authGeneration: 'one',
      connection: 'connected',
      freshness: 'live',
      authorization: sessions.state.byId[id]?.canInteract ? 'interactive' : 'read-only',
    }),
    sessionStores: { hold: () => () => undefined },
    surfaceLayout: undefined,
    useAppActive: () => true,
    useOpenSession: () => seen.openSession,
    useOpenWorkspace: () => seen.openSession,
    useVisible: () => seen.visible,
  };
});

import { SessionRoute } from '../src/app/routes/SessionRoute';

interface Root {
  render(node: ReactNode): void;
  unmount(): void;
}
// React DOM ships no types here, so the import path stays a plain string.
const domClient = 'react-dom/client';
const { createRoot } = (await import(domClient)) as { createRoot: (container: Element) => Root };

const summary = (id: string, extra: Partial<SessionSummary> = {}) =>
  ({
    id,
    name: id,
    cwd: '/work',
    workspaceId: 'w',
    createdAt: '2026-01-01',
    updatedAt: '2026-01-02',
    ...extra,
  }) as SessionSummary;
const stable = {
  route: { key: 'k', name: 'Session', params: { sessionId: SESSION, title: 'One' } },
  navigation: { goBack() {}, isFocused: () => true, navigate() {}, push() {}, setParams() {} },
  composer: { text: new Store({}), captures: new Store({}), contexts: new Store({}) },
  nativeAudio: {},
  nativeRealtime: {},
  runNativeVoice: () => undefined,
  onFocus: () => undefined,
  onWake: async () => undefined,
  searchFiles: async () => [],
};
let root: Root;
/** One render from the navigation root, which builds new callbacks and offline state every time. */
async function render(overrides: Record<string, unknown> = {}) {
  await act(async () =>
    root.render(
      createElement(SessionRoute as never, {
        ...stable,
        phoneTemplate: false,
        listed: true,
        allowGlobalActions: true,
        onOpenHome: () => undefined,
        onRetryActivity: () => undefined,
        ...overrides,
      }),
    ),
  );
  return rowInputs();
}
/** Everything SessionScreen passes on to a row. */
function rowInputs() {
  const props = seen.screens.at(-1)!;
  return {
    slotProps: props.slotProps as Record<string, unknown>,
    onOpenPeer: props.onOpenPeer as (id: string) => (() => void) | undefined,
    markdown: props.markdown,
    statuses: props.statuses,
    crew: props.crew,
    loadParticipantAvatar: props.loadParticipantAvatar,
    loadParticipantName: props.loadParticipantName,
    transcriptNavigation: props.transcriptNavigation,
  };
}
function expectSame(next: ReturnType<typeof rowInputs>, before: ReturnType<typeof rowInputs>) {
  for (const key of Object.keys(before) as (keyof typeof before)[]) expect(next[key], key).toBe(before[key]);
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('window', { HTMLIFrameElement: class {} });
  seen.screens.length = 0;
  seen.visible = true;
  applySessionsSnapshot({ sessions: [summary('s1'), summary('s2')] }, HOST);
  const node = { addEventListener: () => undefined, removeEventListener: () => undefined };
  // Nothing here draws a host element, so React only needs a container to hold.
  root = createRoot({
    ...node,
    nodeType: 1,
    nodeName: 'DIV',
    tagName: 'DIV',
    namespaceURI: 'http://www.w3.org/1999/xhtml',
    ownerDocument: { ...node, nodeType: 9 },
  } as unknown as Element);
});
afterEach(async () => {
  await act(async () => root.unmount());
  applySessionsSnapshot({ sessions: [] }, HOST);
  vi.unstubAllGlobals();
});

it('hands the transcript the same row inputs through host, summary and attention updates', async () => {
  const before = await render();
  expect(before.slotProps.sessionId).toBe(SESSION);
  const renders = seen.screens.length;
  expectSame(await render(), before);
  expectSame(await render({ associated: true }), before);
  await act(async () =>
    applySessionsSnapshot(
      {
        sessions: [
          summary('s1', { updatedAt: '2026-01-03', name: 'Renamed', pendingApprovalCount: 1 }),
          summary('s2', { updatedAt: '2026-01-03', pendingApprovalCount: 1 }),
        ],
      },
      HOST,
    ),
  );
  expect(seen.screens.length).toBeGreaterThan(renders + 2);
  expectSame(rowInputs(), before);
});

it('keeps offline row inputs while the connection callbacks are rebuilt, and calls the latest home opener', async () => {
  const stale = vi.fn();
  const latest = vi.fn();
  const before = await render({ offline: { onRestore: () => undefined }, onOpenHome: stale });
  const after = await render({ offline: { onRestore: () => undefined }, onOpenHome: latest });
  expectSame(after, before);
  (after.slotProps.openHome as () => void)();
  expect(stale).not.toHaveBeenCalled();
  expect(latest).toHaveBeenCalledOnce();
  expect((await render()).slotProps).not.toBe(before.slotProps);
});

it('renews the row inputs when visibility, access or the known sessions change', async () => {
  const before = await render();
  expect(before.slotProps.surfaceVisible).toBe(true);
  expect(before.onOpenPeer('s3')).toBeUndefined();
  seen.visible = false;
  const hidden = await render();
  expect(hidden.slotProps).not.toBe(before.slotProps);
  expect(hidden.slotProps.surfaceVisible).toBe(false);

  await act(async () => applySessionsSnapshot({ sessions: [summary('s1'), summary('s2'), summary('s3')] }, HOST));
  expect(rowInputs().onOpenPeer).not.toBe(before.onOpenPeer);
  expect(rowInputs().onOpenPeer('s3')).toBeTypeOf('function');

  const access = rowInputs().slotProps.canInteract === true;
  await act(async () =>
    sessionsStore.setState((state) => ({
      ...state,
      byId: { ...state.byId, [SESSION]: { ...state.byId[SESSION]!, canInteract: !access } },
    })),
  );
  expect(rowInputs().slotProps).not.toBe(hidden.slotProps);
  expect(rowInputs().slotProps.canInteract).toBe(!access);
});
