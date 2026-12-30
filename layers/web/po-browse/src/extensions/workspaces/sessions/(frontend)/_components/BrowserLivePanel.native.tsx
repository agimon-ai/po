import { runBrowserCallback, useT } from '@agimon-ai/po-core/native';
/**
 * The live tab's connected half: subscribes to live frames (with polling fallback) while on screen, follows
 * the hub's identity list, and turns a frame into an Author canvas.
 * `BrowserLiveView` stays presentational so its stories keep working.
 */
import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';
import type { TransientTab, WebPluginContextItem } from '@agimon-ai/po-core/web';
import { useEffect, useRef, useState } from 'react';

import type { BrowseIdentityWire, BrowseTabWire } from '../../../../../types/webBrowseActivity';
import { authorSourceAction } from '../_lib/authorSourceAction.native';
import {
  browseActivitySource,
  fetchBrowseFrame,
  findBrowseTab,
  interactBrowse,
  listenBrowseLiveFrames,
  manageBrowse,
  sendBrowseLiveFrame,
  takeBrowseSnapshot,
  useBrowseActivity,
} from '../_lib/browseActivityStore.native';
import {
  rebindTab,
  snapshotToAuthor,
  subscribeLiveFrames,
  useTakeover,
  wakeAndWatch,
  wakeRequest,
  type LiveFrameSubscription,
} from '../_lib/browseLive';
import { notCurrentCause, staleLine } from '../_lib/browseModel';
import { toIdentityView } from '../_lib/browseView';
import { usePageVisible } from '../_lib/usePageVisible.native';
import { BrowserLiveView, type BrowserSnapshotState } from './BrowserLiveView.native';
import { browsersTab } from './BrowsersPanel.native';

interface OpenedTab {
  identity: BrowseIdentityWire;
  tab: BrowseTabWire;
}

/** The identity and tab as they are now, or as they were when the tab opened once they are gone. */
function current(sessionId: string | null, opened: OpenedTab): OpenedTab & { gone: boolean } {
  const live = findBrowseTab(sessionId, opened.identity.id, opened.tab.id);
  return live?.tab
    ? { identity: live.identity, tab: live.tab, gone: false }
    : { identity: live?.identity ?? opened.identity, tab: opened.tab, gone: true };
}

/** Read at send time, so a message names the page Po is on now, not the one it was on at open. */
export function browserComposerContext(sessionId: string | null, opened: OpenedTab): WebPluginContextItem {
  const { identity, tab } = current(sessionId, opened);
  return {
    kind: 'browser-tab',
    source: 'po-browse',
    id: `${opened.identity.id}/${opened.tab.id}`,
    label: `${identity.name} · ${tab.title}`,
    content: `The person is watching browser identity "${identity.name}", tab "${tab.title}" at ${tab.url}.`,
  };
}

/**
 * The temporary tab a browser tab row opens; opening the same tab again only
 * focuses it. Like Author's tab it keeps the composer, and every message sent
 * from it tells Po which browser and page the person is looking at.
 */
function liveTabId(identity: BrowseIdentityWire, tab: BrowseTabWire): string {
  return `browse-live-${identity.id}-${tab.id}`.replace(/[^\w-]+/g, '-');
}

/**
 * Moves the person from the tab they watched to the one a wake brought back. The same tab id means
 * this view is already the live tab again, so it is only focused; closing it would close what just opened.
 */
export function switchLiveTab(
  from: OpenedTab,
  to: OpenedTab,
  openTransientTab: (tab: TransientTab) => void,
  closeTransientTab: (tabId: string) => void,
): void {
  const oldId = liveTabId(from.identity, from.tab);
  openTransientTab(browserLiveTab(to.identity, to.tab));
  if (liveTabId(to.identity, to.tab) !== oldId) closeTransientTab(oldId);
}

export function browserLiveTab(identity: BrowseIdentityWire, tab: BrowseTabWire): TransientTab {
  const opened: OpenedTab = { identity, tab };
  return {
    id: liveTabId(identity, tab),
    label: `${identity.name} › ${tab.title}`,
    panel: (props: WebPluginSlotProps) => <BrowserLivePanel {...props} opened={opened} />,
    retainComposer: true,
    composerContext: (sessionId) => browserComposerContext(sessionId, opened),
  };
}

export function BrowserLivePanel(props: WebPluginSlotProps & { opened: OpenedTab }) {
  const t = useT();
  const { sessionId, opened, openTransientTab, closeTransientTab } = props;
  // Subscribes to the hub's list; `current` then reads the same store state.
  const activity = useBrowseActivity(sessionId);
  const now = current(sessionId, opened);
  const sleeping = now.identity.state === 'asleep' || now.identity.state === 'crashed';
  const [wake, setWake] = useState<'idle' | 'waking' | { error: string }>('idle');
  const [frameSrc, setFrameSrc] = useState<string>();
  const [frameClosed, setFrameClosed] = useState(false);
  const [problem, setProblem] = useState<'timeout' | 'error'>();
  const closed = now.gone || sleeping || frameClosed;
  const visible = usePageVisible();
  const tabId = opened.tab.id;

  const liveSubRef = useRef<LiveFrameSubscription | undefined>(undefined);
  useEffect(() => {
    // No stream or polling while hidden or closed; unmounting (another tab selected) stops them too.
    if (sessionId === null || closed || !visible) return;
    const sub = subscribeLiveFrames({
      pageId: tabId,
      send: (payload) => sendBrowseLiveFrame(sessionId, payload),
      listen: (viewerId, onPayload) => listenBrowseLiveFrames(sessionId, viewerId, onPayload),
      fetchFrame: (since, signal) => fetchBrowseFrame(sessionId, tabId, since, signal),
      onFrame: ({ src }) => {
        setFrameSrc(src);
        setProblem(undefined);
      },
      onUnchanged: () => setProblem(undefined),
      onClosed: () => setFrameClosed(true),
      onProblem: (state) => setProblem(state),
    });
    liveSubRef.current = sub;
    return () => {
      if (liveSubRef.current === sub) liveSubRef.current = undefined;
      sub.stop();
    };
  }, [sessionId, tabId, closed, visible]);

  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [snapshot, setSnapshot] = useState<BrowserSnapshotState>('idle');
  const author = authorSourceAction(props);

  const onSnapshot = async () => {
    if (author === undefined || sessionId === null || snapshot === 'taking') return;
    setSnapshot('taking');
    const next = await snapshotToAuthor(
      t,
      takeBrowseSnapshot,
      { sessionId, tabId, identity: opened.identity.id, url: now.tab.url },
      author,
      openTransientTab,
    );
    if (mounted.current) setSnapshot(next);
  };

  const waking = useRef(false);
  const onWake = async () => {
    // A ref, not state: a second tap in the same frame must not start a second relaunch.
    if (sessionId === null || waking.current || activity.busy?.[opened.identity.id] !== undefined) return;
    waking.current = true;
    setWake('waking');
    const identityId = opened.identity.id;
    const result = await wakeAndWatch(
      t,
      runBrowserCallback,
      () => manageBrowse(sessionId, wakeRequest(now.identity), t('browse.ui.wakingUp', 'Waking up')),
      (fallback) => {
        const identity = findBrowseTab(sessionId, identityId, '')?.identity;
        const tab = identity && rebindTab(identity, opened.tab.url, fallback);
        return identity && tab ? { identity, tab } : undefined;
      },
      (listener) => browseActivitySource.subscribe(listener),
    );
    waking.current = false;
    if (!mounted.current) return;
    if ('error' in result) {
      setWake({ error: result.error });
      return;
    }
    setWake('idle');
    setFrameClosed(false);
    switchLiveTab(opened, result.target, openTransientTab, closeTransientTab);
  };

  const stale = staleLine(t, problem, now.tab.current);
  const notCurrent = notCurrentCause(now.identity, now.gone || frameClosed, wake);
  const takeover = useTakeover(
    t,
    (action) => {
      if (sessionId === null) return Promise.resolve('closed');
      liveSubRef.current?.notifyInteract();
      return interactBrowse(sessionId, tabId, action);
    },
    sessionId !== null && !closed && notCurrent === undefined && frameSrc !== undefined,
  );

  return (
    <BrowserLiveView
      identity={toIdentityView(t, now.identity, Date.now())}
      tab={{ id: now.tab.id, title: now.tab.title, url: now.tab.url, current: now.tab.current }}
      frameSrc={frameSrc}
      onFrameLoad={() => liveSubRef.current?.ack()}
      closed={closed}
      stale={stale}
      snapshot={author === undefined ? undefined : snapshot}
      onSnapshot={() => void onSnapshot()}
      notCurrent={notCurrent}
      onWake={now.identity.profile === false ? undefined : () => void onWake()}
      onOpenBrowsers={() => openTransientTab(browsersTab())}
      control={takeover.control}
      onToggleControl={takeover.onToggle}
      onAction={takeover.onAction}
      controlNotice={takeover.notice}
    />
  );
}
