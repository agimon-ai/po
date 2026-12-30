import type { t as translate } from '@agimon-ai/po-core/web';

/**
 * What the web and native browser surfaces share: the view types, the wire
 * checks for the hub's list and the session method replies, and the words the
 * dock and the live view show. Host-neutral, so each host's store and
 * components read the same rules.
 */
import type {
  BrowseActivityPayload,
  BrowseFrameOutput,
  BrowseIdentityWire,
  BrowseSnapshotOutput,
  BrowseTabWire,
} from '../../../../../types/webBrowseActivity';

export type BrowserIdentityState = 'active' | 'idle' | 'asleep' | 'crashed';

export interface BrowserTabView {
  id: string;
  title: string;
  url: string;
  /** The tab Po is working in. */
  current: boolean;
}

export interface BrowserIdentityView {
  /** Profile name; one identity is one isolated browser profile. */
  id: string;
  name: string;
  state: BrowserIdentityState;
  window: 'headed' | 'headless';
  /** False for a temporary browser, which has no profile to sleep, wake or reopen. */
  profile?: boolean;
  /** What Po is doing in this browser right now, in plain words. */
  activity?: string;
  /** Pre-formatted, e.g. "4 min ago". */
  lastUsed: string;
  /** Epoch milliseconds, when supplied by the live hub rather than a static fixture. */
  lastUsedAt?: number;
  tabs: BrowserTabView[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const STATES: ReadonlySet<unknown> = new Set(['active', 'idle', 'asleep', 'crashed']);

function isTab(value: unknown): value is BrowseTabWire {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.title === 'string' &&
    typeof value.url === 'string' &&
    typeof value.current === 'boolean' &&
    typeof value.lastAccessedAt === 'number'
  );
}

function parseIdentity(value: unknown): BrowseIdentityWire | null {
  if (
    !isRecord(value) ||
    typeof value.id !== 'string' ||
    typeof value.name !== 'string' ||
    !STATES.has(value.state) ||
    (value.window !== 'headed' && value.window !== 'headless') ||
    typeof value.lastUsedAt !== 'number' ||
    !Array.isArray(value.tabs)
  )
    return null;
  return { ...(value as unknown as BrowseIdentityWire), tabs: value.tabs.filter(isTab) };
}

/** The hub's `browse_activity` payload, with malformed identities and tabs dropped. */
export function parseBrowseActivity(input: unknown): BrowseActivityPayload | null {
  if (!isRecord(input) || !Array.isArray(input.identities)) return null;
  return {
    identities: input.identities.map(parseIdentity).filter((item): item is BrowseIdentityWire => item !== null),
    ...(input.contained === true ? { contained: true } : {}),
    ...(input.stale === true ? { stale: true } : {}),
  };
}

function isSeq(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** A `frame` reply; anything malformed reads as `error`. */
export function parseFrameReply(reply: unknown): BrowseFrameOutput {
  if (!isRecord(reply)) return { state: 'error' };
  if (reply.state === 'ok' && typeof reply.src === 'string' && reply.src.startsWith('data:image/'))
    return { state: 'ok', src: reply.src, ...(isSeq(reply.seq) ? { seq: reply.seq } : {}) };
  if (reply.state === 'unchanged' && isSeq(reply.seq)) return { state: 'unchanged', seq: reply.seq };
  if (reply.state === 'closed' || reply.state === 'timeout') return { state: reply.state };
  return { state: 'error' };
}

/** A `snapshot` reply; anything malformed reads as a failure. */
export function parseSnapshotReply(t: typeof translate, reply: unknown): BrowseSnapshotOutput {
  if (isRecord(reply) && reply.ok === true && typeof reply.path === 'string' && reply.path !== '')
    return { ok: true, path: reply.path };
  if (isRecord(reply) && reply.ok === false && typeof reply.message === 'string') {
    // Only these session-method wrappers belong to Po. Unknown provider details stay verbatim.
    switch (reply.message) {
      case 'This tab has closed.':
        return { ok: false, message: t('browse.snapshot.closed', 'This tab has closed.') };
      case 'The browser did not answer in time. Try again.':
        return {
          ok: false,
          message: t('browse.snapshot.timeout', 'The browser did not answer in time. Try again.'),
        };
      case 'Po could not capture this tab.':
        return { ok: false, message: t('browse.snapshot.captureFailed', 'Po could not capture this tab.') };
      case 'Po could not save the snapshot.':
        return { ok: false, message: t('browse.snapshot.saveFailed', 'Po could not save the snapshot.') };
      default:
        return { ok: false, message: reply.message };
    }
  }
  return { ok: false, message: t('browse.ui.poCouldNotTakeTheSnapshot', 'Po could not take the snapshot.') };
}

/** Profile controls expose only these Po-owned wrappers; keep unknown replies verbatim. */
export function browseManageFailure(t: typeof translate, message: unknown): string {
  switch (message) {
    case "This browser also has another session's tabs, so Po leaves it open.":
      return t('browse.manage.sharedBrowser', "This browser also has another session's tabs, so Po leaves it open.");
    case 'This workspace has no screen, so the browser runs without a window.':
      return t('browse.manage.noScreen', 'This workspace has no screen, so the browser runs without a window.');
    case 'Po could not put this browser to sleep.':
      return t('browse.manage.sleepFailed', 'Po could not put this browser to sleep.');
    case 'Po could not reopen this browser.':
      return t('browse.manage.relaunchFailed', 'Po could not reopen this browser.');
    default:
      return t('browse.ui.poCouldNotReachThisBrowser', 'Po could not reach this browser.');
  }
}

/** Undefined when a `close` reply closed every tab asked for, otherwise the sentence shown. */
export function closeFailure(
  t: typeof translate,
  reply: unknown,
  tabIds: readonly string[],
  identityIds: readonly string[],
): string | undefined {
  if (isRecord(reply) && reply.closed === tabIds.length) return undefined;
  if (identityIds.length > 1) return t('browse.ui.poCouldNotCloseTheseBrowsers', 'Po could not close these browsers.');
  if (identityIds.length === 1) return t('browse.ui.poCouldNotCloseThisBrowser', 'Po could not close this browser.');
  return tabIds.length === 1
    ? t('browse.ui.poCouldNotCloseThisTab', 'Po could not close this tab.')
    : t('browse.ui.poCouldNotCloseEveryTab', 'Po could not close every tab.');
}

/** The identities the dock draws: the hub's list less what a person just closed. */
export function visibleIdentities({
  identities,
  hidden,
}: {
  identities: BrowseIdentityWire[];
  hidden: readonly string[];
}): BrowseIdentityWire[] {
  if (hidden.length === 0) return identities;
  return identities
    .filter((identity) => !hidden.includes(`identity:${identity.id}`))
    .map((identity) => ({ ...identity, tabs: identity.tabs.filter((tab) => !hidden.includes(`tab:${tab.id}`)) }));
}

export function tabCount(t: typeof translate, count: number): string {
  return count === 1
    ? t('browse.tabs.countOne', '{count} tab', { count })
    : t('browse.tabs.count', '{count} tabs', { count });
}

/** The dock's one-line count, e.g. "1 working, 2 asleep". */
export function browserSummary(t: typeof translate, identities: readonly BrowserIdentityView[]): string {
  const count = (state: BrowserIdentityState) => identities.filter((identity) => identity.state === state).length;
  return [
    count('active') > 0 ? t('browse.summary.active', '{count} working', { count: count('active') }) : '',
    count('idle') > 0 ? t('browse.summary.idle', '{count} open', { count: count('idle') }) : '',
    count('asleep') > 0 ? t('browse.summary.asleep', '{count} asleep', { count: count('asleep') }) : '',
    count('crashed') > 0 ? t('browse.summary.crashed', '{count} closed unexpectedly', { count: count('crashed') }) : '',
  ]
    .filter(Boolean)
    .join(', ');
}

/** The status line under an identity's name. */
export function identityLine(t: typeof translate, { state, tabs, activity, lastUsed }: BrowserIdentityView): string {
  if (state === 'active') return activity ?? t('browse.ui.working', 'Working');
  if (state === 'asleep' && tabs.length > 0)
    return t('browse.identity.asleepWithTabs', 'Asleep {time}, keeps {title}{more}', {
      time: lastUsed,
      title: tabs[0]!.title,
      more: tabs.length > 1 ? t('browse.identity.moreTabs', ' and {count} more', { count: tabs.length - 1 }) : '',
    });
  if (state === 'idle') return t('browse.identity.idle', 'Open and waiting, used {time}', { time: lastUsed });
  if (state === 'asleep') return t('browse.identity.asleep', 'Asleep {time}', { time: lastUsed });
  return t(
    'browse.ui.closedUnexpectedlyPoReopensItTheNextTimeATaskNeedsIt',
    'Closed unexpectedly. Po reopens it the next time a task needs it.',
  );
}

/** Why the live frame is not current, from the last frame reply that was not a frame. */
export function staleLine(
  t: typeof translate,
  problem: 'timeout' | 'error' | undefined,
  current: boolean,
): string | undefined {
  if (problem === 'timeout')
    return current
      ? t(
          'browse.ui.theBrowserIsSlowToAnswerTheLastFrameStaysHere',
          'The browser is slow to answer. The last frame stays here.',
        )
      : t('browse.ui.poIsOnAnotherTab', 'Po is on another tab');
  return problem === 'error'
    ? t('browse.ui.poCouldNotReachThisBrowserTryingAgain', 'Po could not reach this browser. Trying again.')
    : undefined;
}

/** Why the live view no longer shows a current page. */
export type BrowserNotCurrent =
  | { cause: 'asleep' | 'crashed' | 'closed' | 'waking' }
  | { cause: 'wake-failed'; error: string };

/** The cause to show over a live view that is not current, or undefined while it is live. */
export function notCurrentCause(
  identity: { state: BrowserIdentityState },
  gone: boolean,
  wake: 'idle' | 'waking' | { error: string },
): BrowserNotCurrent | undefined {
  if (wake === 'waking') return { cause: 'waking' };
  if (typeof wake === 'object') return { cause: 'wake-failed', error: wake.error };
  if (identity.state === 'asleep' || identity.state === 'crashed') return { cause: identity.state };
  return gone ? { cause: 'closed' } : undefined;
}

/** The title and guidance over a live view that is not current. */
export function notCurrentCopy(t: typeof translate, state: BrowserNotCurrent): { title: string; description: string } {
  switch (state.cause) {
    case 'asleep':
      return {
        title: t('browse.live.asleepTitle', 'This browser is asleep'),
        description: t('browse.live.asleepDescription', 'Wake it to keep watching this page.'),
      };
    case 'crashed':
      return {
        title: t('browse.live.crashedTitle', 'This browser closed unexpectedly'),
        description: t('browse.live.crashedDescription', 'Wake it to reopen this page and keep watching.'),
      };
    case 'waking':
      return {
        title: t('browse.ui.wakingUp', 'Waking up'),
        description: t('browse.live.wakingDescription', 'Po is reopening this browser and its pages.'),
      };
    case 'wake-failed':
      return { title: t('browse.live.wakeFailedTitle', 'Po could not wake this browser'), description: state.error };
    default:
      return {
        title: t('browse.live.closedTitle', 'This tab is closed'),
        description: t('browse.live.closedDescription', 'Open Browsers to watch another tab.'),
      };
  }
}

/** The live view's badge and footer, and whether Po is working on the tab shown. */
export function liveStatus(
  t: typeof translate,
  identity: BrowserIdentityView,
  tab: BrowserTabView,
  closed: boolean,
  stale: string | undefined,
): { live: boolean; badge: string; footer: string } {
  const live = !closed && identity.state === 'active' && tab.current;
  return {
    live,
    badge: closed
      ? t('browse.ui.closed', 'Closed')
      : live
        ? t('browse.ui.poIsWorking', 'Po is working')
        : t('browse.ui.watching', 'Watching'),
    footer: closed
      ? t('browse.ui.thisTabIsClosedTheLastFrameStaysHere', 'This tab is closed. The last frame stays here.')
      : (stale ??
        (live
          ? (identity.activity ?? t('browse.ui.poIsWorkingHere', 'Po is working here'))
          : t('browse.ui.poIsNotOnThisTabRightNow', 'Po is not on this tab right now'))),
  };
}
