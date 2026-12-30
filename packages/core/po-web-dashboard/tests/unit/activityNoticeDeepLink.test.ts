// @vitest-environment jsdom
import {
  defineWebPlugin,
  type ActivityGroupContribution,
  type SessionLiveStatus,
  type TransientTab,
  type WebPluginSlotProps,
} from '@agimon-ai/po-core/web';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const openTransientTabMock = vi.fn<(tab: TransientTab) => void>();
const liveStatus: SessionLiveStatus = {
  authorization: 'interactive',
  connection: 'connected',
  freshness: 'live',
  authGeneration: 'gen-1',
};

vi.mock('../../src/web/stores/usePluginSlotProps', () => ({
  usePluginSlotProps: () =>
    ({
      sessionId: 's1',
      openTransientTab: openTransientTabMock,
      renderSlot: () => null,
      ownerLiveStatus: liveStatus,
      resolveSessionLiveStatus: () => liveStatus,
    }) as unknown as WebPluginSlotProps,
}));

import { ActivityDock } from '../../src/web/features/activity/ActivityDock';
import { webPluginCompositionStore } from '../../src/web/lib/pluginCompositions';
import { installSessionWebPlugins, resetWebPlugins } from '../../src/web/lib/pluginRegistry';
import {
  getInAppNoticeState,
  peekPendingNoticeFocus,
  resetInAppNotices,
  setPendingNoticeFocus,
} from '../../src/web/stores/inAppNoticeStore';
import { sessionsStore } from '../../src/web/stores/sessionsStore';

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('ActivityDock notice deep link', () => {
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    openTransientTabMock.mockReset();
    resetWebPlugins();
    resetInAppNotices();
    sessionsStore.setState((current) => ({
      ...current,
      activeId: 's1',
      byId: {
        s1: {
          summary: {
            id: 's1',
            name: 'Review session',
            workspaceId: 'w1',
            cwd: '/repo',
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
            phase: 'idle',
            phaseSince: '2026-01-01T00:00:00.000Z',
            attach: 'attached',
            pendingMessageCount: 0,
            everPrompted: true,
            awaitingInput: false,
            dormant: false,
            pendingApprovalCount: 0,
          },
          attach: 'attached',
          reason: '',
          replayed: 0,
          dropped: 0,
        },
      },
      order: ['s1'],
      connected: true,
      updateRequired: false,
      transferringToId: null,
      hydrated: true,
    }));
    webPluginCompositionStore.setState(() => ({
      phase: 'ready',
      mounts: {
        host: { phase: 'ready' },
        'workspace:w1': { phase: 'ready' },
        'session:s1': { phase: 'ready' },
      },
    }));
  });

  afterEach(() => {
    resetWebPlugins();
    resetInAppNotices();
    vi.unstubAllGlobals();
  });

  function renderDock() {
    const container = document.createElement('div');
    const root = createRoot(container);
    act(() => {
      root.render(createElement(ActivityDock, { onClose: () => undefined, onOpenContent: () => undefined }));
    });
    return {
      unmount: () => act(() => root.unmount()),
    };
  }

  it('resolves a warm notice tap through resolveTransientTab with focus ref.id', async () => {
    const reviewTab: TransientTab = { id: 'review-tab', label: 'Review', panel: () => null };
    const resolveTab = vi.fn<NonNullable<ActivityGroupContribution['resolveTransientTab']>>(async () => ({
      status: 'resolved',
      tab: reviewTab,
    }));
    installSessionWebPlugins('s1', [
      defineWebPlugin({
        id: 'po-review',
        activityGroups: [
          {
            name: 'review',
            keys: 'r',
            noticeRefKinds: ['review'],
            resolveTransientTab: resolveTab,
          },
        ],
      }),
    ]);

    const dock = renderDock();
    try {
      await act(async () => {
        setPendingNoticeFocus({ sessionId: 's1', ref: { kind: 'review', id: 'esc-42' } });
        await flush();
      });

      expect(peekPendingNoticeFocus('s1')).toBeNull();
      expect(resolveTab).toHaveBeenCalledWith(
        {
          version: 1,
          groupId: 'review',
          descriptor: { v: 1, kind: 'review', params: { focus: 'esc-42' } },
        },
        expect.objectContaining({ sessionId: 's1' }),
      );
      expect(openTransientTabMock).toHaveBeenCalledWith(reviewTab);
      expect(getInAppNoticeState().notices).toHaveLength(0);
    } finally {
      dock.unmount();
    }
  });

  it('keeps pending focus during loading and late group registration without showing an unavailable toast', async () => {
    webPluginCompositionStore.setState(() => ({
      phase: 'loading',
      mounts: {
        host: { phase: 'loading' },
      },
    }));
    setPendingNoticeFocus({ sessionId: 's1', ref: { kind: 'review', id: 'esc-cold' } });

    const dock = renderDock();
    try {
      await act(async () => {
        await flush();
      });
      expect(peekPendingNoticeFocus('s1')).toMatchObject({ ref: { kind: 'review', id: 'esc-cold' } });
      expect(getInAppNoticeState().notices).toHaveLength(0);

      await act(async () => {
        webPluginCompositionStore.setState(() => ({
          phase: 'ready',
          mounts: {
            host: { phase: 'ready' },
            'workspace:w1': { phase: 'ready' },
            'session:s1': { phase: 'ready' },
          },
        }));
        await flush();
      });
      expect(peekPendingNoticeFocus('s1')).toMatchObject({ ref: { kind: 'review', id: 'esc-cold' } });
      expect(getInAppNoticeState().notices).toHaveLength(0);

      const reviewTab: TransientTab = { id: 'review-tab', label: 'Review', panel: () => null };
      const resolveTab = vi.fn<NonNullable<ActivityGroupContribution['resolveTransientTab']>>(async () => ({
        status: 'resolved',
        tab: reviewTab,
      }));
      await act(async () => {
        installSessionWebPlugins('s1', [
          defineWebPlugin({
            id: 'po-review',
            activityGroups: [
              {
                name: 'review',
                keys: 'r',
                noticeRefKinds: ['review'],
                resolveTransientTab: resolveTab,
              },
            ],
          }),
        ]);
        await flush();
      });

      expect(peekPendingNoticeFocus('s1')).toBeNull();
      expect(resolveTab).toHaveBeenCalledOnce();
      expect(openTransientTabMock).toHaveBeenCalledWith(reviewTab);
      expect(getInAppNoticeState().notices).toHaveLength(0);
    } finally {
      dock.unmount();
    }
  });

  it('leaves approval and feedback pending notices untouched', async () => {
    const dock = renderDock();
    try {
      await act(async () => {
        setPendingNoticeFocus({ sessionId: 's1', ref: { kind: 'approval', id: 'ap-1' } });
        await flush();
      });
      expect(peekPendingNoticeFocus('s1')).toMatchObject({ ref: { kind: 'approval', id: 'ap-1' } });
      expect(openTransientTabMock).not.toHaveBeenCalled();
      expect(getInAppNoticeState().notices).toHaveLength(0);

      await act(async () => {
        setPendingNoticeFocus({ sessionId: 's1', ref: { kind: 'feedback', id: 'fb-1' } });
        await flush();
      });
      expect(peekPendingNoticeFocus('s1')).toMatchObject({ ref: { kind: 'feedback', id: 'fb-1' } });
      expect(openTransientTabMock).not.toHaveBeenCalled();
      expect(getInAppNoticeState().notices).toHaveLength(0);
    } finally {
      dock.unmount();
    }
  });
});
