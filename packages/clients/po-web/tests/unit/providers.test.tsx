// @vitest-environment jsdom
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('@agimon-ai/po-web-dashboard', () => ({
  restoreSealedSession: vi.fn(async () => true),
  webPluginsInstalled: () => true,
  webPluginDiagnostics: () => [],
  onSealedSignInRequired: () => () => {},
  bindBundledWebTemplates: vi.fn(),
  bindDashboardTranscriptWatcher: vi.fn(),
  bindDashboardReadOnlyTranscriptWatcher: vi.fn(),
  sessionModes: vi.fn(),
  onComposerSubmitted: vi.fn(),
  restoreLivePushRegistration: vi.fn(),
  acquireModelContext: vi.fn(),
  disposeModelContextAdapter: vi.fn(),
  installWebPlugins: vi.fn(),
  installSettingsReturnObserver: vi.fn(),
  invokeServerMethod: vi.fn(),
  onHubConnected: vi.fn(),
  sendFrame: vi.fn(),
  sendHubFrame: vi.fn(),
  sessionsStore: { state: { byId: { owner: {} } } },
  completeNoticeNavigation: vi.fn(),
  openTransientTab: vi.fn(),
  closeTransientTab: vi.fn(),
  setNoticeNavigationHandler: vi.fn(),
  setWebPluginHostPlatform: vi.fn(),
  setShellBridge: vi.fn(),
  onCaptureStatus: vi.fn(),
}));
vi.mock('@agimon-ai/po-web-dashboard/views', () => ({ InAppNoticeHost: () => null }));
vi.mock('@agimon-ai/po-template-advanced/webClient', () => ({ webPlugin: { id: 'template-advanced' } }));
vi.mock('@agimon-ai/po-template-desktop/webClient', () => ({ webPlugin: { id: 'template-desktop' } }));
vi.mock('@agimon-ai/po-template-elegant/webClient', () => ({ webPlugin: { id: 'template-elegant' } }));
vi.mock('@agimon-ai/po-web-components', () => ({
  TooltipProvider: ({ children }: { children: React.ReactNode }) => children,
  Button: () => null,
}));
const navigate = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('@tanstack/react-router', () => ({ createRouter: () => ({ navigate }), RouterProvider: () => null }));
vi.mock('../../src/web/routes/routeTree', () => ({ routeTree: {} }));
vi.mock('../../src/web/lib/pluginRuntime', async () => ({
  startSessionWebPluginRuntime: () => () => {},
  WebPluginPackagesContext: (await import('react')).createContext([]),
}));
vi.mock('../../src/web/app/sessionRuntime', () => ({ startSessionRuntime: () => () => {} }));
vi.mock('../../src/web/app/sessionTranscriptWatch', () => ({
  watchSessionTranscript: vi.fn(),
  watchLocalTranscriptReadOnly: vi.fn(),
}));

import {
  bindBundledWebTemplates,
  completeNoticeNavigation,
  disposeModelContextAdapter,
  restoreSealedSession,
  setNoticeNavigationHandler,
} from '@agimon-ai/po-web-dashboard';

// Importing the module binds the bundled templates.
import { Providers } from '../../src/web/app/Providers';

// Bound once at import, before any test clears the mocks.
const bundled = vi.mocked(bindBundledWebTemplates).mock.calls[0]?.[0];

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it('bundles Elegant, the default, then Advanced and Desktop, so each renders before a composition loads', () => {
  expect(bundled).toEqual([{ id: 'template-elegant' }, { id: 'template-advanced' }, { id: 'template-desktop' }]);
});

it('reports a connection failure after cleanup without stopping the runtime again', async () => {
  const error = new Error('Restore failed');
  vi.mocked(restoreSealedSession).mockRejectedValueOnce(error);
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    const { unmount } = render(<Providers />);
    unmount();
    await waitFor(() => expect(log).toHaveBeenCalledWith('Cockpit connection failed.', error));
    expect(disposeModelContextAdapter).toHaveBeenCalledOnce();
  } finally {
    log.mockRestore();
  }
});

it('routes a feedback intent to its owner and leaves completion to the transcript unless routing fails', async () => {
  render(<Providers />);
  const handle = vi.mocked(setNoticeNavigationHandler).mock.calls.at(-1)?.[0];
  const intent = { sessionId: 'owner', ref: { kind: 'feedback', id: 'r' } } as const;
  handle?.(intent);
  expect(navigate).toHaveBeenCalledWith({ to: '/session/$sessionId', params: { sessionId: 'owner' } });
  expect(completeNoticeNavigation).not.toHaveBeenCalled();
  navigate.mockRejectedValueOnce(new Error('unavailable'));
  handle?.(intent);
  await waitFor(() => expect(completeNoticeNavigation).toHaveBeenCalledWith(intent));
});
