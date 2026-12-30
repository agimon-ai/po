import { t, useT } from '@agimon-ai/po-core/native';
/**
 * The Browser tab on the phone: the hub's identities, a live frame per tab (with polling fallback), and the
 * actions each sheet offers. `BrowsersPanelView.native` stays presentational for its stories.
 */
import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';
import { useEffect, useRef, useState } from 'react';
import { Image, Share } from 'react-native';

import { authorSourceAction } from '../_lib/authorSourceAction.native';
import {
  closeBrowse,
  fetchBrowseFrame,
  listenBrowseLiveFrames,
  manageBrowse,
  sendBrowseLiveFrame,
  takeBrowseSnapshot,
  useBrowseActivity,
} from '../_lib/browseActivityStore.native';
import { snapshotToAuthor, subscribeLiveFrames, wakeRequest, type LiveFrameSubscription } from '../_lib/browseLive';
import { visibleIdentities } from '../_lib/browseModel';
import { toIdentityView } from '../_lib/browseView';
import { usePageVisible } from '../_lib/usePageVisible.native';
import { browserLiveTab } from './BrowserLivePanel.native';
import { BrowsersPanelView, FramePlaceholder } from './BrowsersPanelView.native';

/** The temporary tab the Activity sheet's Browser heading opens. */
export function browsersTab(): Parameters<WebPluginSlotProps['openTransientTab']>[0] {
  return { id: 'browse-browsers', label: t('browse.ui.browsers', 'Browsers'), panel: BrowsersPanel };
}

const FILL = { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 } as const;

/** A tab's latest frame, subscribed while the card is mounted and the app is in front. */
function TabFrame({ sessionId, tabId, visible }: { sessionId: string; tabId: string; visible: boolean }) {
  const [src, setSrc] = useState<string>();
  const [failed, setFailed] = useState(false);
  const liveSubRef = useRef<LiveFrameSubscription | undefined>(undefined);
  useEffect(() => {
    if (!visible) return;
    const sub = subscribeLiveFrames({
      pageId: tabId,
      send: (payload) => sendBrowseLiveFrame(sessionId, payload),
      listen: (viewerId, onPayload) => listenBrowseLiveFrames(sessionId, viewerId, onPayload),
      fetchFrame: (since, signal) => fetchBrowseFrame(sessionId, tabId, since, signal),
      onFrame: ({ src: nextSrc }) => {
        setSrc(nextSrc);
        setFailed(false);
      },
      onUnchanged: () => setFailed(false),
      onClosed: () => setFailed(false),
      onProblem: () => setFailed(true),
    });
    liveSubRef.current = sub;
    return () => {
      if (liveSubRef.current === sub) liveSubRef.current = undefined;
      sub.stop();
    };
  }, [sessionId, tabId, visible]);
  if (src !== undefined) {
    return <Image source={{ uri: src }} resizeMode="cover" style={FILL} onLoad={() => liveSubRef.current?.ack()} />;
  }
  return failed ? <FramePlaceholder unavailable /> : undefined;
}

export function BrowsersPanel(props: WebPluginSlotProps) {
  const t = useT();
  const { sessionId, openTransientTab, openSettings } = props;
  const activity = useBrowseActivity(sessionId);
  const visible = usePageVisible();
  const [error, setError] = useState<string>();
  // The share sheet is its own confirmation, so the phone only notes a snapshot still saving.
  const [saving, setSaving] = useState<Readonly<Record<string, string>>>({});
  const author = authorSourceAction(props);
  const wire = (identityId: string) => activity.identities.find((identity) => identity.id === identityId);
  const liveTabIds = (identityId: string) => {
    const identity = wire(identityId);
    return identity && identity.state !== 'asleep' ? identity.tabs.map((tab) => tab.id) : [];
  };

  return (
    <BrowsersPanelView
      identities={visibleIdentities(activity).map((identity) => toIdentityView(t, identity))}
      loading={sessionId !== null && !activity.loaded}
      renderFrame={(identity, tab) =>
        sessionId === null || identity.state === 'asleep' ? undefined : (
          <TabFrame key={tab.id} sessionId={sessionId} tabId={tab.id} visible={visible} />
        )
      }
      busy={activity.busy}
      canShowWindow={!activity.contained}
      error={error ?? activity.error}
      tabNotice={saving}
      {...(openSettings === undefined ? {} : { onOpenSettings: () => openSettings('browser') })}
      onWatch={(identityId, tabId) => {
        const identity = wire(identityId);
        const tab = identity?.tabs.find((item) => item.id === tabId);
        if (identity && tab) openTransientTab(browserLiveTab(identity, tab));
      }}
      onSnapshot={
        author === undefined || sessionId === null
          ? undefined
          : (identityId, tabId) => {
              const tab = wire(identityId)?.tabs.find((item) => item.id === tabId);
              if (!tab || saving[tabId] !== undefined) return;
              setError(undefined);
              setSaving((now) => ({ ...now, [tabId]: t('browse.ui.savingSnapshot', 'Saving snapshot') }));
              void snapshotToAuthor(
                t,
                takeBrowseSnapshot,
                { sessionId, tabId, identity: identityId, url: tab.url },
                author,
                openTransientTab,
              ).then((result) => {
                setSaving((now) => Object.fromEntries(Object.entries(now).filter(([id]) => id !== tabId)));
                if (result !== 'idle') setError(result.error);
              });
            }
      }
      // ponytail: no clipboard dependency on native, so the system share sheet offers Copy.
      onCopyUrl={(url) =>
        void Share.share({ message: url }).catch(() =>
          setError(t('browse.ui.poCouldNotShareTheURL', 'Po could not share the URL.')),
        )
      }
      onCloseTab={(_identityId, tabId) => sessionId && void closeBrowse(sessionId, { tabIds: [tabId] })}
      onCloseBrowser={(identityId) =>
        sessionId && void closeBrowse(sessionId, { tabIds: liveTabIds(identityId), identityIds: [identityId] })
      }
      onSleep={(identityId) =>
        sessionId &&
        void manageBrowse(
          sessionId,
          { method: 'sleep', profileName: identityId },
          t('browse.ui.goingToSleep', 'Going to sleep'),
        )
      }
      onWake={(identityId) => {
        const identity = wire(identityId);
        if (!sessionId || !identity) return;
        void manageBrowse(sessionId, wakeRequest(identity), t('browse.ui.wakingUp', 'Waking up'));
      }}
      onToggleWindow={(identityId, window) =>
        sessionId &&
        void manageBrowse(
          sessionId,
          { method: 'relaunch', profileName: identityId, headless: window === 'headless', urls: [] },
          t('browse.ui.reopeningPagesReload', 'Reopening, pages reload'),
        )
      }
    />
  );
}
