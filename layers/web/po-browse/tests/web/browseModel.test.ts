import { t } from '@agimon-ai/po-core/web';
import { registerLocaleCatalog, setLocale } from '@agimon-ai/po-core/web';
import { describe, expect, it } from 'vitest';

import {
  browserSummary,
  browseManageFailure,
  closeFailure,
  parseSnapshotReply,
  identityLine,
  liveStatus,
  staleLine,
  tabCount,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/browseModel';
import type { BrowserIdentityView } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/browseModel';

const tab = { id: 't', title: 'Inbox', url: 'https://mail.test/', current: true };
const view = (state: BrowserIdentityView['state'], extra: Partial<BrowserIdentityView> = {}): BrowserIdentityView => ({
  id: state,
  name: state,
  state,
  window: 'headed',
  lastUsed: '4 min ago',
  tabs: [tab],
  ...extra,
});

describe('the shared browser copy', () => {
  it('uses the supplied translator while preserving provider replies', () => {
    const translate: typeof t = (key, _fallback, vars) => `${key}:${vars?.count ?? ''}`;
    expect(tabCount(translate, 3)).toBe('browse.tabs.count:3');
    expect(parseSnapshotReply(translate, null)).toEqual({
      ok: false,
      message: 'browse.ui.poCouldNotTakeTheSnapshot:',
    });
    expect(parseSnapshotReply(translate, { ok: false, message: 'Provider message' })).toEqual({
      ok: false,
      message: 'Provider message',
    });
    expect(closeFailure(translate, {}, ['tab'], [])).toBe('browse.ui.poCouldNotCloseThisTab:');
    expect(closeFailure(translate, { closed: 1 }, ['tab'], [])).toBeUndefined();
  });
  it('switches snapshot wrappers between English and Chinese without changing paths or raw replies', () => {
    const messages = [
      ['This tab has closed.', 'browse.snapshot.closed', '此标签页已关闭。'],
      ['The browser did not answer in time. Try again.', 'browse.snapshot.timeout', '浏览器未及时响应，请重试。'],
      ['Po could not capture this tab.', 'browse.snapshot.captureFailed', 'Po 无法截取此标签页。'],
      ['Po could not save the snapshot.', 'browse.snapshot.saveFailed', 'Po 无法保存快照。'],
    ] as const;
    const remove = registerLocaleCatalog(
      'zh-CN',
      Object.fromEntries(messages.map(([, key, chinese]) => [key, chinese])),
    );
    try {
      for (const locale of ['en', 'zh-CN', 'en'] as const) {
        setLocale(locale);
        for (const [english, , chinese] of messages)
          expect(parseSnapshotReply(t, { ok: false, message: english })).toEqual({
            ok: false,
            message: locale === 'zh-CN' ? chinese : english,
          });
        const path = '/artifacts/截图.png';
        expect(parseSnapshotReply(t, { ok: true, path })).toEqual({ ok: true, path });
        const raw = 'Provider error: https://example.com/原文';
        expect(parseSnapshotReply(t, { ok: false, message: raw })).toEqual({ ok: false, message: raw });
      }
    } finally {
      setLocale('en');
      remove();
    }
  });
  it('switches only Po-owned profile-control wrappers between English and Chinese', () => {
    const messages = [
      [
        "This browser also has another session's tabs, so Po leaves it open.",
        'browse.manage.sharedBrowser',
        '此浏览器还打开了其他会话的标签页，因此 Po 会保持其打开状态。',
      ],
      [
        'This workspace has no screen, so the browser runs without a window.',
        'browse.manage.noScreen',
        '此工作区没有屏幕，因此浏览器以无窗口模式运行。',
      ],
      ['Po could not put this browser to sleep.', 'browse.manage.sleepFailed', 'Po 无法让此浏览器休眠。'],
      ['Po could not reopen this browser.', 'browse.manage.relaunchFailed', 'Po 无法重新打开此浏览器。'],
    ] as const;
    const remove = registerLocaleCatalog(
      'zh-CN',
      Object.fromEntries(messages.map(([, key, chinese]) => [key, chinese])),
    );
    try {
      for (const locale of ['en', 'zh-CN', 'en'] as const) {
        setLocale(locale);
        for (const [english, , chinese] of messages)
          expect(browseManageFailure(t, english)).toBe(locale === 'zh-CN' ? chinese : english);
        expect(browseManageFailure(t, 'Provider /private/raw-error')).not.toContain('/private/raw-error');
      }
    } finally {
      setLocale('en');
      remove();
    }
  });
  it('translates Po labels and counts without translating page titles, URLs, or provider activity', () => {
    const remove = registerLocaleCatalog('zh-CN', {
      'browse.tabs.count': '{count} 个标签页',
      'browse.summary.active': '{count} 个工作中',
      'browse.ui.poIsWorking': 'Po 工作中',
      'browse.identity.idle': '上次使用于{time}',
    });
    try {
      setLocale('zh-CN');
      expect(tabCount(t, 3)).toBe('3 个标签页');
      expect(browserSummary(t, [view('active')])).toBe('1 个工作中');
      expect(identityLine(t, view('idle'))).toBe('上次使用于4 min ago');
      expect(identityLine(t, view('active', { activity: 'Provider raw activity' }))).toBe('Provider raw activity');
      expect(liveStatus(t, view('active'), tab, false, undefined).badge).toBe('Po 工作中');
      expect(tab.title).toBe('Inbox');
      expect(tab.url).toBe('https://mail.test/');
    } finally {
      setLocale('en');
      remove();
    }
    expect(tabCount(t, 3)).toBe('3 tabs');
  });
  it('counts tabs and summarises identities by state', () => {
    expect(tabCount(t, 1)).toBe('1 tab');
    expect(tabCount(t, 3)).toBe('3 tabs');
    expect(browserSummary(t, [view('active'), view('asleep'), view('asleep'), view('crashed')])).toBe(
      '1 working, 2 asleep, 1 closed unexpectedly',
    );
  });

  it('writes one status line per state', () => {
    expect(identityLine(t, view('active', { activity: 'Reading mail' }))).toBe('Reading mail');
    expect(identityLine(t, view('active'))).toBe('Working');
    expect(identityLine(t, view('idle'))).toBe('Open and waiting, used 4 min ago');
    expect(identityLine(t, view('asleep', { tabs: [tab, { ...tab, id: 'u' }] }))).toBe(
      'Asleep 4 min ago, keeps Inbox and 1 more',
    );
    expect(identityLine(t, view('asleep', { tabs: [] }))).toBe('Asleep 4 min ago');
    expect(identityLine(t, view('crashed'))).toContain('Closed unexpectedly');
  });

  it('explains a stale frame and labels the live view', () => {
    expect(staleLine(t, undefined, true)).toBeUndefined();
    expect(staleLine(t, 'timeout', false)).toBe('Po is on another tab');
    expect(staleLine(t, 'timeout', true)).toContain('slow to answer');
    expect(staleLine(t, 'error', true)).toContain('could not reach');

    expect(liveStatus(t, view('active', { activity: 'Typing' }), tab, false, undefined)).toEqual({
      live: true,
      badge: 'Po is working',
      footer: 'Typing',
    });
    expect(liveStatus(t, view('idle'), tab, false, 'Po is on another tab')).toEqual({
      live: false,
      badge: 'Watching',
      footer: 'Po is on another tab',
    });
    expect(liveStatus(t, view('active'), tab, true, undefined)).toMatchObject({ live: false, badge: 'Closed' });
  });
});
