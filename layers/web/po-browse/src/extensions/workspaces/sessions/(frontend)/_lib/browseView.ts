import type { t as translate } from '@agimon-ai/po-core/web';

import type { BrowseIdentityWire } from '../../../../../types/webBrowseActivity';
import { identityLine, type BrowserIdentityView } from './browseModel';

/** The tab's host, which is what a person scans for; the full URL lives in the live view. */
export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    // Not a URL (for example a bare title): show it as is.
    return url;
  }
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** "just now", "4 min ago", "2 h ago", "3 d ago". */
export function timeAgo(t: typeof translate, at: number, now: number): string {
  const elapsed = Math.max(0, now - at);
  if (elapsed < MINUTE_MS) return t('browse.ui.justNow', 'just now');
  if (elapsed < HOUR_MS)
    return t('browse.time.minuteAgo', '{count} min ago', { count: Math.floor(elapsed / MINUTE_MS) });
  if (elapsed < DAY_MS) return t('browse.time.hourAgo', '{count} h ago', { count: Math.floor(elapsed / HOUR_MS) });
  return t('browse.time.dayAgo', '{count} d ago', { count: Math.floor(elapsed / DAY_MS) });
}

/** The hub's identity as the dock draws it, with the epoch retained for self-ageing status text. */
export function toIdentityView(
  t: typeof translate,
  identity: BrowseIdentityWire,
  now: number = Date.now(),
): BrowserIdentityView {
  return {
    id: identity.id,
    name: identity.profile === false ? t('browse.ui.temporaryBrowser', 'Temporary browser') : identity.name,
    state: identity.state,
    window: identity.window,
    ...(identity.profile === undefined ? {} : { profile: identity.profile }),
    lastUsed: timeAgo(t, identity.lastUsedAt, now),
    lastUsedAt: identity.lastUsedAt,
    tabs: identity.tabs.map(({ id, title, url, current }) => ({ id, title, url, current })),
  };
}

/** The unchanged status copy and its next age boundary; static states need no clock. */
export function identityClock(
  t: typeof translate,
  identity: BrowserIdentityView,
  now: number,
): { text: string; nextMs?: number } {
  const at = identity.lastUsedAt;
  if (at === undefined || (identity.state !== 'idle' && identity.state !== 'asleep'))
    return { text: identityLine(t, identity) };
  const elapsed = Math.max(0, now - at);
  const unit = elapsed < HOUR_MS ? MINUTE_MS : elapsed < DAY_MS ? HOUR_MS : DAY_MS;
  return {
    text: identityLine(t, { ...identity, lastUsed: timeAgo(t, at, now) }),
    nextMs: now < at ? at - now + MINUTE_MS : unit - (elapsed % unit),
  };
}
