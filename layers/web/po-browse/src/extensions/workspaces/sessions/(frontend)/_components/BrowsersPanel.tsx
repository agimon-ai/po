import { t, useT } from '@agimon-ai/po-core/web';
/**
 * The Browser tab's connected half: the hub's identities, a live frame per tab (with polling fallback), and
 * the actions each menu offers. `BrowsersPanelView` stays presentational for its stories.
 */
import type { TransientTab, WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { useEffect, useRef, useState } from 'react';

import { authorSourceAction } from '../_lib/authorSourceAction';
import {
  closeBrowse,
  fetchBrowseFrame,
  listenBrowseLiveFrames,
  manageBrowse,
  sendBrowseLiveFrame,
  takeBrowseSnapshot,
  useBrowseActivity,
} from '../_lib/browseActivityStore';
import { snapshotToAuthor, subscribeLiveFrames, wakeRequest, type LiveFrameSubscription } from '../_lib/browseLive';
import { visibleIdentities } from '../_lib/browseModel';
import { toIdentityView } from '../_lib/browseView';
import { usePageVisible } from '../_lib/usePageVisible';
import { browserLiveTab } from './BrowserLivePanel';
import { BrowsersPanelView, FramePlaceholder } from './BrowsersPanelView';

/** The temporary tab the dock's Browser heading opens. */
export function browsersTab(): TransientTab {
  return { id: 'browse-browsers', label: t('browse.ui.browsers', 'Browsers'), panel: BrowsersPanel };
}

/** How long "URL copied" stays on a card. */
const COPIED_MS = 2_000;

/** A tab's latest frame, subscribed while the card and the page are on screen. */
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
    return (
      <img
        src={src}
        alt=""
        className="absolute inset-0 size-full object-cover object-top"
        onLoad={() => liveSubRef.current?.ack()}
      />
    );
  }
  return failed ? <FramePlaceholder unavailable /> : undefined;
}

export function BrowsersPanel(props: WebPluginSlotProps) {
  const t = useT();
  const { sessionId, openTransientTab, openSettings } = props;
  const activity = useBrowseActivity(sessionId);
  const visible = usePageVisible();
  const [error, setError] = useState<string>();
  const [tabNotice, setTabNotice] = useState<Readonly<Record<string, string>>>({});
  // `only` changes the note only while it still reads that, so a late clear never hides a newer one.
  const notice = (tabId: string, text: string | undefined, only?: string) =>
    setTabNotice((now) => {
      if (only !== undefined && now[tabId] !== only) return now;
      const { [tabId]: _, ...rest } = now;
      return text === undefined ? rest : { ...rest, [tabId]: text };
    });
  const author = authorSourceAction(props);
  const wire = (identityId: string) => activity.identities.find((identity) => identity.id === identityId);
  // An asleep browser has no live tabs to close; dismissing it is enough.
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
      tabNotice={tabNotice}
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
              if (!tab || tabNotice[tabId] !== undefined) return;
              setError(undefined);
              notice(tabId, t('browse.ui.savingSnapshot', 'Saving snapshot'));
              void snapshotToAuthor(
                t,
                takeBrowseSnapshot,
                { sessionId, tabId, identity: identityId, url: tab.url },
                author,
                openTransientTab,
              ).then((result) => {
                notice(tabId, undefined);
                if (result !== 'idle') setError(result.error);
              });
            }
      }
      onCopyUrl={(url, tabId) => {
        setError(undefined);
        navigator.clipboard.writeText(url).then(
          () => {
            const copied = t('browse.ui.urlCopied', 'URL copied');
            notice(tabId, copied);
            setTimeout(() => notice(tabId, undefined, copied), COPIED_MS);
          },
          () => setError(t('browse.ui.poCouldNotCopyTheURL', 'Po could not copy the URL.')),
        );
      }}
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
