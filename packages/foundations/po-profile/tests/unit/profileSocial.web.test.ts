import { formatMessage, translateMessage } from '@agimon-ai/po-core/locale';
import { currentLocale, registerLocaleCatalog, setLocale } from '@agimon-ai/po-core/web';
import { TabsContent } from '@agimon-ai/po-web-components';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { ProfileOrganization } from '../../src/extensions/(frontend)/_components/ProfileOrganization';
import { ProfileProgress } from '../../src/extensions/(frontend)/_components/ProfileProgress';
import { profileProgressModel } from '../../src/extensions/(frontend)/_components/profileProgressModel';
import {
  AboutPanel,
  AvatarStrip,
  CheckInsPanel,
  EditProfileCard,
  MemoryPanel,
  NewProfileCard,
  ProfileHero,
  ProfileTileRows,
} from '../../src/extensions/(frontend)/_components/ProfileSocial';
import { editProfileValues, parseSocialTab } from '../../src/extensions/(frontend)/_components/profileSocialTypes';
import {
  ageLabel,
  editsFor,
  lockedFields,
  socialProfile,
  whenLabel,
} from '../../src/extensions/(frontend)/_lib/profileSocial';
import type { ManagementProfileDetail, ManagementProfileSummary } from '../../src/types/profileManagement';

const english = (_key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
  formatMessage(fallback, vars);
const chinese = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
  translateMessage(
    {
      'zh-CN': {
        'profile.time.today': '今天 {time}',
        'profile.time.tomorrow': '明天 {time}',
        'profile.time.justNow': '刚刚',
        'profile.sessions.one': '在 {count} 个打开的会话中',
        'profile.sessions.many': '在 {count} 个打开的会话中',
      },
    },
    'zh-CN',
    key,
    fallback,
    vars,
  );

const revision = (char: string) => char.repeat(64);
const summary: ManagementProfileSummary = {
  name: 'rhea',
  identity: { name: 'Rhea', role: 'Architect' },
  origin: 'personal',
  sourceId: 'files',
  kind: 'discovered',
  isDefault: true,
  editableSections: ['identity', 'persona', 'playbook', 'settings'],
};
const detail: ManagementProfileDetail = {
  ...summary,
  identity: { name: 'Rhea', role: 'Architect' },
  wake: { periodMs: 6 * 3_600_000, period: '6h', prompt: 'Check in on open work' },
  domains: ['development'],
  envKeys: [],
  persona: [
    { file: 'profile.md', text: 'Systems architect.\n', truncated: false },
    { file: 'SOUL.md', text: 'Calm and exact.', truncated: false },
    { file: 'AGENTS.md', text: 'Review open work.', truncated: false },
  ],
  revisions: { identity: revision('a'), persona: revision('b'), playbook: revision('c'), settings: revision('d') },
};

describe('socialProfile', () => {
  it('renders selected-language controls and wake labels without translating profile data', () => {
    const before = currentLocale();
    const remove = registerLocaleCatalog('zh-CN', {
      'profile.ui.cancel': '取消',
      'profile.ui.newProfile': '新建角色配置',
      'profile.ui.create': '创建',
      'profile.wake.hours': '每 {count} 小时',
    });
    try {
      setLocale('zh-CN');
      const html = renderToStaticMarkup(createElement(NewProfileCard, { initialName: 'Rhea' }));
      expect(html).toContain('新建角色配置');
      expect(html).toContain('取消');
      expect(html).toContain('Rhea');
      expect(
        socialProfile(
          (key, fallback, vars) =>
            key === 'profile.wake.hours' ? formatMessage('每 {count} 小时', vars) : formatMessage(fallback, vars),
          summary,
          detail,
        ).checkIn,
      ).toBe('每 6 小时');
      setLocale('en');
      expect(renderToStaticMarkup(createElement(NewProfileCard))).toContain('New profile');
    } finally {
      setLocale(before);
      remove();
    }
  });
  it('reads the bio from profile.md, keeps style and routine apart, and maps the check-in', () => {
    const now = new Date(2026, 10, 24, 9, 0).getTime();
    const profile = socialProfile(english, summary, detail, {
      sessions: [{ sessionId: 's1', bot: true, nextCheckInAt: now + 3_600_000 }],
    });
    expect(profile.bio).toBe('Systems architect.');
    expect(profile.persona?.map(({ file }) => file)).toEqual(['SOUL.md']);
    expect(profile.playbook).toBe('Review open work.');
    expect(profile.checkInInterval).toBe('6h');
    expect(profile.activeSummary).toBe('In 1 open chat');
    expect(profile.activeSessionId).toBe('s1');
  });

  it('maps a saved hourly schedule and selects Hourly for a new schedule', () => {
    const profile = socialProfile(english, summary, { ...detail, wake: { periodMs: 3_600_000, period: '1h' } });
    expect(profile.checkInInterval).toBe('1h');
    for (const checkInInterval of [profile.checkInInterval, undefined]) {
      const markup = renderToStaticMarkup(createElement(CheckInsPanel, { profile: { ...profile, checkInInterval } }));
      expect(markup).toMatch(/aria-pressed="true"[^>]*>Hourly<\/button>/u);
    }
  });

  it('leaves an interval the chips do not offer unselected', () => {
    const profile = socialProfile(english, summary, { ...detail, wake: { periodMs: 45 * 60_000, period: '45m' } });
    expect(profile.checkInEnabled).toBe(true);
    expect(profile.checkInInterval).toBeUndefined();
  });
});

describe('editsFor', () => {
  const profile = socialProfile(english, summary, detail);

  it('sends nothing when nothing changed', () => {
    expect(editsFor(detail, profile, editProfileValues(profile))).toEqual([]);
  });

  it('sends only the changed sections, each with its own revision', () => {
    const values = { ...editProfileValues(profile), bio: 'New bio', routine: 'Daily review' };
    expect(editsFor(detail, profile, values)).toEqual([
      { section: 'identity', revision: revision('a'), values: { bio: 'New bio' } },
      { section: 'playbook', revision: revision('c'), values: { text: 'Daily review' } },
    ]);
  });
});

describe('whenLabel', () => {
  it('names today and tomorrow', () => {
    const now = new Date(2026, 10, 24, 9, 0).getTime();
    expect(whenLabel(new Date(2026, 10, 24, 17, 0).getTime(), now, 'en', english)).toMatch(/^Today /);
    expect(whenLabel(new Date(2026, 10, 25, 9, 0).getTime(), now, 'en', english)).toMatch(/^Tomorrow /);
  });
});

it('formats profile dates, ages and counts in the selected language', () => {
  const now = new Date(2026, 10, 24, 9, 0).getTime();
  const tomorrow = new Date(2026, 10, 25, 17, 0).getTime();
  expect(whenLabel(tomorrow, now, 'zh-CN', chinese)).toBe(
    `明天 ${new Intl.DateTimeFormat('zh-CN', { hour: 'numeric', minute: '2-digit' }).format(tomorrow)}`,
  );
  expect(ageLabel(now, now, 'zh-CN', chinese)).toBe('刚刚');
  for (const [minutes, unit, amount] of [
    [5, 'minute', 5],
    [120, 'hour', 2],
    [2880, 'day', 2],
  ] as const) {
    for (const locale of ['en', 'zh-CN'])
      expect(ageLabel(now - minutes * 60_000, now, locale, locale === 'en' ? english : chinese)).toBe(
        new Intl.RelativeTimeFormat(locale, { style: 'short' }).format(-amount, unit),
      );
  }
  const old = now - 30 * 24 * 60 * 60_000;
  expect(ageLabel(old, now, 'zh-CN', chinese)).toBe(
    new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric' }).format(old),
  );
  for (const count of [1, 2]) {
    const status = { sessions: Array.from({ length: count }, (_, index) => ({ sessionId: `s${index}`, bot: true })) };
    expect(socialProfile(chinese, summary, detail, status, 'zh-CN').activeSummary).toBe(`在 ${count} 个打开的会话中`);
    expect(socialProfile(english, summary, detail, status, 'en').activeSummary).toBe(
      `In ${count} open ${count === 1 ? 'chat' : 'chats'}`,
    );
  }
});

describe('MemoryPanel', () => {
  const base = {
    profile: { displayName: 'Rhea' },
    items: [],
    onRemember: async () => undefined,
    onForget: async () => undefined,
    error: 'offline',
  };

  it('offers Retry on a failed memory read only when there is a way to read again', () => {
    const failed = renderToStaticMarkup(createElement(MemoryPanel, { ...base, onRetry: () => {} }));
    expect(failed).toContain('Couldn&#x27;t load memories');
    expect(failed).toContain('role="alert"');
    expect(failed).toContain('>Retry<');
    expect(renderToStaticMarkup(createElement(MemoryPanel, base))).not.toContain('>Retry<');
  });

  it('distinguishes loading, empty and populated memory lists', () => {
    const ready = { ...base, error: undefined };
    const loading = renderToStaticMarkup(createElement(MemoryPanel, { ...ready, loading: true }));
    expect(loading).toContain('Loading memories');
    expect(loading).not.toContain('Search memories');
    expect(loading).not.toContain('Nothing saved yet');
    expect(renderToStaticMarkup(createElement(MemoryPanel, ready))).toContain('Nothing saved yet');
    const items = [
      { id: '1', text: 'Keep reviews short', origin: 'user', age: 'Today' },
      { id: '2', text: 'Use metric units', origin: 'learned', age: 'Yesterday' },
    ] as const;
    const single = renderToStaticMarkup(createElement(MemoryPanel, { ...ready, items: items.slice(0, 1) }));
    expect(single).toContain('Search 1 memory...');
    const populated = renderToStaticMarkup(createElement(MemoryPanel, { ...ready, items }));
    expect(populated).toContain('Search 2 memories...');
    expect(populated).toContain('Keep reviews short');
    expect(populated).toContain('Added by you');
    expect(populated).toContain('Use metric units');
    expect(populated).toContain('Learned');
  });
});

const editable = socialProfile(english, summary, detail);
const readOnly = { ...editable, readOnlyReason: 'Managed by your team', displayName: 'Managed Rhea' };
const noop = () => {};

it('allows messaging managed profiles without exposing edit or delete actions', () => {
  const actions = { tab: 'about' as const, onTabChange: noop, onMessage: noop, onEdit: noop, onDelete: noop };
  const managed = renderToStaticMarkup(createElement(ProfileHero, { ...actions, profile: readOnly, isDefault: false }));
  expect(managed).toContain('Managed by your team');
  expect(managed).toContain('Read-only profile');
  expect(managed).toContain('Start chat');
  expect(managed).not.toContain('Edit profile');
  expect(managed).not.toContain('More profile actions');
  const local = renderToStaticMarkup(createElement(ProfileHero, { ...actions, profile: editable, isDefault: true }));
  expect(local).toContain('Edit profile');
  expect(local).toContain('More profile actions');
  expect(local).toContain('>Default<');
});

it('offers Scripts after Memory even when profile files are read-only', () => {
  const markup = renderToStaticMarkup(
    createElement(ProfileHero, {
      profile: readOnly,
      isDefault: false,
      tab: 'scripts',
      onTabChange: noop,
      showScripts: true,
    }),
  );
  expect(markup.indexOf('>Memory<')).toBeGreaterThan(0);
  expect(markup.indexOf('>Scripts<')).toBeGreaterThan(markup.indexOf('>Memory<'));
  expect(markup).toMatch(/aria-selected="true"[^>]*>Scripts</u);
});
it.each([
  ['daily', 'Checks in daily'],
  ['6h', 'Checks in every 6h'],
  [undefined, 'Custom schedule'],
] as const)('shows the schedule for interval %s when the profile is active', (interval, label) => {
  const profile = {
    ...editable,
    activeState: 'running' as const,
    activeSummary: 'In 2 open chats',
    checkInInterval: interval,
    checkIn: 'Custom schedule',
    nextCheckIn: 'Tomorrow',
    timezone: 'Europe/Paris',
  };
  const markup = renderToStaticMarkup(
    createElement(ProfileHero, { profile, isDefault: false, tab: 'checkins', onTabChange: noop }),
  );
  expect(markup).toContain('In 2 open chats');
  expect(markup).toContain(label);
  expect(markup).toContain('(next Tomorrow)');
  expect(markup).toContain('Paris');
});

it('shows the directory controls and renders only the initial batch', () => {
  const profiles = Array.from({ length: 25 }, (_, i) => ({ ...editable, name: String(i), displayName: 'Person ' + i }));
  const markup = renderToStaticMarkup(createElement(AvatarStrip, { profiles, onSelect: noop }));
  expect(markup).toContain('Search by name');
  expect(markup).toContain('Filter by workspace');
  expect(markup).toContain('Person 19');
  expect(markup).not.toContain('Person 20');
  expect(markup).toContain('Load more profiles');
});

it('marks the selected profile, shows the Default badge, and only offers creation when available', () => {
  const props = {
    profiles: [editable, { ...readOnly, name: 'managed' }],
    selectedName: 'managed',
    defaultName: editable.name,
    onSelect: noop,
  };
  const markup = renderToStaticMarkup(createElement(AvatarStrip, props));
  expect(markup).toMatch(/aria-pressed="false"[^>]*>.*?Rhea<.*?aria-pressed="true"[^>]*>.*?Managed Rhea</);
  expect(markup).toContain('>Default<');
  expect(markup).not.toContain('>New<');
  expect(renderToStaticMarkup(createElement(AvatarStrip, { ...props, onNew: noop }))).toContain('>New<');
});

it('shows each routine with its own checks and optional daily targets', () => {
  const profile = socialProfile(english, summary, {
    ...detail,
    routines: [
      {
        id: 'reviews',
        objective: 'Keep reviews moving',
        checks: ['Link the review'],
        kpis: [
          { id: 'review', action: 'Review changes', target: 5, window: 'daily', timezone: 'Australia/Sydney' },
          { id: 'resolve', action: 'Resolve blockers', target: 2, window: 'daily', timezone: 'UTC' },
        ],
      },
      { id: 'reports', objective: 'Report progress', checks: ['Link the report'] },
    ],
  });
  const html = renderToStaticMarkup(createElement(AboutPanel, { profile }));
  expect(html).toMatch(
    /Keep reviews moving.*Checklist.*Link the review.*Review changes.*5 daily.*Australia.*Sydney.*Resolve blockers.*2 daily.*UTC.*Report progress.*Link the report/,
  );
  expect(html.match(/KPI targets/g)).toHaveLength(1);
  expect(html).toContain('Ask Po in Help to set up or change routines.');
  expect(editsFor({ ...detail, routines: profile.routines }, profile, editProfileValues(profile))).toEqual([]);
});

it('shows each objective with its target, timing, done condition and evidence', () => {
  const base = { unit: 'requests', doneCondition: 'Owner confirmed', requiredEvidence: 'Request link' };
  const profile = socialProfile(english, summary, {
    ...detail,
    objectives: [
      {
        ...base,
        id: 'sweep',
        measure: 'Inbox sweeps',
        target: 2,
        window: { period: 'weekly', timeZone: 'Australia/Sydney' },
      },
      { ...base, id: 'overdue', measure: 'Overdue closed', target: 10, deadline: '2027-01-31T12:00:00Z' },
    ],
  });
  const html = renderToStaticMarkup(createElement(AboutPanel, { profile }));
  expect(html).toMatch(
    /Inbox sweeps.*2 requests weekly.*Australia.*Sydney.*Done when.*Owner confirmed.*Evidence.*Request link.*Overdue closed.*10 requests.*Due [^<]*2027/,
  );
  expect(html).not.toContain('No objectives set');
  expect(renderToStaticMarkup(createElement(AboutPanel, { profile: editable }))).toContain('No objectives set');
});

it('keeps playbook instructions separate and directs empty routines to Help', () => {
  const configured = renderToStaticMarkup(createElement(AboutPanel, { profile: editable, onEdit: noop }));
  expect(configured).toContain('Calm and exact.');
  expect(configured).toContain('Review open work.');
  expect(configured).not.toContain('>Edit<');
  expect(configured).not.toContain('Add routine');
  const profile = { ...socialProfile(english, summary), preset: 'focused', voice: 'quiet', envKeys: ['TOKEN', 'KEY'] };
  const defaults = renderToStaticMarkup(createElement(AboutPanel, { profile, onEdit: noop }));
  expect(defaults).toContain('Uses your standard Po style.');
  expect(defaults).toContain('No routine added yet.');
  expect(defaults).not.toContain('Add routine');
  expect(defaults).toContain('Ask Po in Help to set up or change routines.');
  expect(configured).toContain('No routine added yet.');
  expect(configured).toContain('Playbook');
  expect(defaults).toContain('Preset: focused · Voice: quiet · 2 secret keys');
  expect(defaults).not.toContain('TOKEN');
  const lockedRoutine = renderToStaticMarkup(
    createElement(AboutPanel, {
      profile: { ...profile, lockedFields: { routine: { reason: 'locked' } } },
      onEdit: noop,
    }),
  );
  expect(lockedRoutine).not.toContain('Add routine');
  const minimal = renderToStaticMarkup(createElement(AboutPanel, { profile: socialProfile(english, summary) }));
  expect(minimal).not.toContain('Advanced setup');
});

it('preserves the schedule for a managed profile but disables changes', () => {
  const profile = {
    ...readOnly,
    activeSummary: 'In 1 open chat',
    activeState: 'waiting' as const,
    nextCheckIn: 'Today',
  };
  const markup = renderToStaticMarkup(createElement(CheckInsPanel, { profile, initialDirty: true, onOpenChat: noop }));
  expect(markup).toContain('In 1 open chat');
  expect(markup).toContain('Open chat');
  expect(markup).toContain('Next check-in: Today');
  expect(markup).toMatch(
    /<button[^>]*disabled=""[^>]*aria-pressed="true"[^>]*>6h<|<button[^>]*aria-pressed="true"[^>]*disabled=""[^>]*>6h</,
  );
  expect(markup).not.toContain('>Save<');
});

it('allows saving a change that turns automatic check-ins off', () => {
  const profile = { ...editable, checkInEnabled: false, checkInInterval: undefined, checkInPrompt: undefined };
  const clean = renderToStaticMarkup(createElement(CheckInsPanel, { profile }));
  expect(clean).toContain('Use fallback period (1h) in assistant sessions unless standing routines cover the day.');
  expect(clean).not.toContain('>Save<');
  const changed = renderToStaticMarkup(createElement(CheckInsPanel, { profile, initialDirty: true }));
  expect(changed).toContain('>Save<');
  expect(changed).not.toContain('Next check-in:');
  const scheduled = renderToStaticMarkup(createElement(CheckInsPanel, { profile: editable }));
  expect(scheduled).toContain('after the next chat');
});

it('keeps the draft visible on a revision conflict and only offers supported photo changes', () => {
  const conflict = renderToStaticMarkup(
    createElement(EditProfileCard, { profile: editable, showConflict: true, onReload: noop }),
  );
  expect(conflict).toContain('File changed elsewhere.');
  expect(conflict).toContain('Reload latest');
  expect(conflict).toContain('Systems architect.');
  expect(conflict).not.toContain('Change photo');
  const normal = renderToStaticMarkup(
    createElement(EditProfileCard, { profile: editable, onChangePhoto: noop, error: 'Save failed' }),
  );
  expect(normal).toContain('Change photo');
  expect(normal).toContain('Save failed');
  expect(normal).not.toContain('Reload latest');
});

it('previews a normalized handle from the new profile name', () => {
  expect(renderToStaticMarkup(createElement(NewProfileCard, {}))).toContain('@new-agent');
  expect(renderToStaticMarkup(createElement(NewProfileCard, { initialName: '  Rhea / Architect!  ' }))).toContain(
    '@rhea-architect',
  );
});

it('distinguishes an unavailable profile inventory from loading or a genuinely empty inventory', () => {
  const loading = renderToStaticMarkup(createElement(ProfileTileRows, { profiles: undefined }));
  expect(loading).toContain('Loading profiles');
  expect(loading).not.toContain('No profiles yet');
  const empty = renderToStaticMarkup(createElement(ProfileTileRows, { profiles: [], onOpenAll: noop }));
  expect(empty).toContain('No profiles yet');
  expect(empty).toContain('Open Profiles');
  expect(empty).not.toContain('All profiles');
  const unavailable = renderToStaticMarkup(
    createElement(ProfileTileRows, { profiles: [], unavailable: true, onOpenAll: noop }),
  );
  expect(unavailable).toContain('available right now.');
  expect(unavailable).not.toContain('No profiles yet');
  expect(unavailable).toContain('All profiles');
});

it('keeps available profiles visible during a partial failure and marks the default', () => {
  const profile = { ...editable, activeSummary: 'In 1 open chat' };
  const markup = renderToStaticMarkup(
    createElement(ProfileTileRows, {
      profiles: [profile, { ...readOnly, name: 'managed' }],
      defaultName: profile.name,
      unavailable: true,
      onOpen: noop,
    }),
  );
  expect(markup).toContain('In 1 open chat');
  expect(markup).toContain('Managed Rhea');
  expect(markup.match(/>Default</g)).toHaveLength(1);
  expect(markup).toContain('available right now.');
});

it('picks SOUL.md by name when another persona file comes first', () => {
  const profile = {
    ...editable,
    persona: [
      { file: 'NOTES.md', text: 'Scratch notes.' },
      { file: 'SOUL.md', text: 'Real style.' },
    ],
  };
  expect(editProfileValues(profile).style).toBe('Real style.');
});

it('skips edits for truncated files and non-editable sections in lockedFields and editsFor', () => {
  const truncatedDetail: ManagementProfileDetail = {
    ...detail,
    persona: [
      { file: 'profile.md', text: 'Cut bio', truncated: true },
      { file: 'SOUL.md', text: 'Cut style', truncated: true },
      { file: 'AGENTS.md', text: 'Cut routine', truncated: true },
    ],
  };
  const truncatedLocks = lockedFields(truncatedDetail);
  expect(truncatedLocks).toEqual({
    bio: { reason: 'shortened', file: 'profile.md' },
    style: { reason: 'shortened', file: 'SOUL.md' },
    routine: { reason: 'shortened', file: 'AGENTS.md' },
  });
  const truncatedProfile = socialProfile(english, summary, truncatedDetail);
  const editedTruncated = {
    ...editProfileValues(truncatedProfile),
    displayName: 'Rhea Renamed',
    bio: 'Attempted bio overwrite',
    style: 'Attempted style overwrite',
    routine: 'Attempted routine overwrite',
  };
  expect(editsFor(truncatedDetail, truncatedProfile, editedTruncated)).toEqual([
    { section: 'identity', revision: revision('a'), values: { name: 'Rhea Renamed' } },
  ]);

  const partialDetail: ManagementProfileDetail = {
    ...detail,
    editableSections: ['identity', 'playbook', 'settings'],
  };
  expect(lockedFields(partialDetail)).toEqual({ style: { reason: 'locked' } });
  const partialProfile = socialProfile(english, summary, partialDetail);
  expect(
    editsFor(partialDetail, partialProfile, {
      ...editProfileValues(partialProfile),
      style: 'Blocked style edit',
      routine: 'Allowed routine edit',
    }),
  ).toEqual([{ section: 'playbook', revision: revision('c'), values: { text: 'Allowed routine edit' } }]);

  const cardLocked = renderToStaticMarkup(createElement(EditProfileCard, { profile: partialProfile }));
  expect(cardLocked).toMatch(/id="edit-style"[^>]*readonly=""|readonly=""[^>]*id="edit-style"/i);
  expect(cardLocked).toContain('This part of the profile can&#x27;t be edited here.');

  const cardShortened = renderToStaticMarkup(createElement(EditProfileCard, { profile: truncatedProfile }));
  expect(cardShortened).toContain('Preview shortened. Edit SOUL.md directly to change it.');
});

it('renders one tablist whose triggers match the panel ids when ProfileHero wraps TabsContent children', () => {
  const markup = renderToStaticMarkup(
    createElement(
      ProfileHero,
      { profile: editable, isDefault: true, tab: 'about', onTabChange: noop },
      createElement(TabsContent, { value: 'about' }, createElement('div', null, 'About body')),
      createElement(TabsContent, { value: 'checkins' }, createElement('div', null, 'Check-ins body')),
      createElement(TabsContent, { value: 'memory' }, createElement('div', null, 'Memory body')),
    ),
  );
  expect(markup.match(/role="tablist"/g)).toHaveLength(1);
  const controls = [...markup.matchAll(/aria-controls="([^"]+)"/g)].map((m) => m[1]);
  expect(controls.length).toBeGreaterThanOrEqual(3);
  for (const id of controls) {
    expect(markup).toContain(`id="${id}"`);
  }
});

it('shows the fieldLocked reason in CheckInsPanel when host settings are locked, without workspace copy', () => {
  const hostLocked = {
    ...editable,
    readOnlyReason: "This part of the profile can't be edited here.",
  };
  const markup = renderToStaticMarkup(createElement(CheckInsPanel, { profile: hostLocked }));
  expect(markup).toContain('This part of the profile can&#x27;t be edited here.');
  expect(markup).not.toContain('read-only in a workspace');
  expect(markup).not.toContain('>Save<');
});

it('renders profile bio as markdown and clamps long bios with a Show more toggle', () => {
  const shortMarkup = renderToStaticMarkup(
    createElement(ProfileHero, {
      profile: { ...editable, bio: 'Short **bold** bio.' },
      isDefault: false,
      tab: 'about',
      onTabChange: noop,
    }),
  );
  expect(shortMarkup).toMatch(/<strong[^>]*>bold<\/strong>/);
  expect(shortMarkup).not.toContain('Show more');
  expect(shortMarkup).not.toContain('max-h-24');

  const longMarkup = renderToStaticMarkup(
    createElement(ProfileHero, {
      profile: { ...editable, bio: '## Rules\n\n' + 'Long **bio** sentence. '.repeat(20) },
      isDefault: false,
      tab: 'about',
      onTabChange: noop,
    }),
  );
  expect(longMarkup).toContain('<h2');
  expect(longMarkup).toMatch(/<strong[^>]*>bio<\/strong>/);
  expect(longMarkup).toContain('max-h-24');
  expect(longMarkup).toContain('Show more');
  expect(longMarkup).toContain('aria-expanded="false"');
});

it('renders Organization tab trigger and workspace-grouped assistant rows with state-neutral partial coverage', () => {
  expect(parseSocialTab('organization')).toBe('organization');
  expect(parseSocialTab('invalid')).toBe('about');
  const hero = renderToStaticMarkup(
    createElement(ProfileHero, {
      profile: editable,
      isDefault: false,
      tab: 'organization',
      onTabChange: noop,
      showScripts: true,
      showOrganization: true,
    }),
  );
  expect(hero).toContain('>Organization<');
  expect(hero.indexOf('>Scripts<')).toBeLessThan(hero.indexOf('>Organization<'));

  // Avatar images load after mount, so observe the host-local lookups during server rendering.
  const portraits: string[] = [];
  const org = renderToStaticMarkup(
    createElement(ProfileOrganization, {
      displayName: 'Dev Po',
      workspaceScoped: false,
      state: 'ready',
      onRetry: noop,
      onOpenSession: noop,
      onOpenOrgChart: noop,
      renderOrganizationChart: ({ profileItem, sessionIds }) =>
        createElement('section', null, profileItem, ':', sessionIds.join(',')),
      organizationAvatarUrls: new Proxy(
        {},
        {
          get: (_, id: string) => {
            portraits.push(id);
            return '/' + id + '.png';
          },
        },
      ),
      onCreateAssistant: noop,
      data: {
        revision: 1,
        profile: { name: 'dev-po', origin: 'personal', sourceId: 'files' },
        scope: 'host',
        coverage: 'partial',
        unattributedBots: 1,
        workspaces: [
          {
            workspaceId: 'ws-a',
            workspaceName: 'po-studio',
            available: true,
            bots: [
              {
                sessionId: 'bot-lead',
                name: 'dev-po-lead',
                state: 'live',
                coordinator: true,
                reporting: { status: 'implicit-home', sessionId: 'home', sessionName: 'home-coord', bot: false },
                coordinates: [
                  { workspaceId: 'ws-a', sessionId: 'bot-triage', sessionName: 'dev-po-triage', bot: true },
                ],
              },
              {
                sessionId: 'bot-triage',
                name: 'dev-po-triage',
                state: 'live',
                coordinator: false,
                reporting: {
                  status: 'workspace-coordinator',
                  sessionId: 'bot-lead',
                  sessionName: 'dev-po-lead',
                  bot: true,
                },
                coordinates: [],
              },
            ],
          },
        ],
      },
    }),
  );
  expect(org).toContain('<section>dev-po:bot-lead,bot-triage</section>');
  expect(portraits).toEqual(['bot-lead', 'bot-triage']);
  expect(org).not.toContain('Completed tasks');
  expect(org).toContain('Decision controls');
  expect(org).not.toContain('Open organization chart');
  expect(org).toContain('po-studio');
  expect(org).toContain('dev-po-lead');
  expect(org).toContain('dev-po-triage');
  expect(org).toContain('Open assistant session');
  expect(org).toContain('Create assistant');
  expect(org).toContain('1 assistant on this host has no recorded profile binding yet');
  expect(org).not.toContain('1 dormant assistant on this host');
  expect(org).toContain('ordinary session');

  const unsupported = renderToStaticMarkup(
    createElement(ProfileOrganization, {
      displayName: 'Dev Po',
      workspaceScoped: false,
      state: 'unsupported',
      onRetry: noop,
    }),
  );
  expect(unsupported).toContain('Organization view is not available on this host');
});

describe('profile progress', () => {
  const ref = {
    kind: 'approval' as const,
    id: 'ask',
    expectedRevision: 3,
    sessionId: 'local',
    canResolve: true,
    title: 'Publish release notes?',
  };
  const progress = {
    asOf: 1,
    timeZone: 'UTC',
    coverage: 'complete' as const,
    today: { completedTasks: 3, verifiedRoutineCredits: 2 },
    thisWeek: { completedTasks: 17, verifiedRoutineCredits: 8 },
    outstanding: {
      inProgress: 2,
      awaitingReturn: 1,
      overdue: 0,
      actionableBlockers: 0,
      delegationSummaries: [],
      actionRefs: [ref, { kind: 'measurement_unavailable' as const, positionId: 'p', count: 1 }],
    },
  };
  const props = { name: 'Tuck', role: 'Release', progress };
  it('separates periods and credits, opening only the exact request on demand', () => {
    const opened: unknown[] = [];
    const model = profileProgressModel({ ...props, openActionTarget: (item) => opened.push(item) }, true, english);
    expect(model.counts).toEqual(progress.thisWeek);
    expect(model.requests).toHaveLength(1);
    expect(model.objective).toBe('Needs a number');
    expect(opened).toHaveLength(0);
    model.requests[0]?.open?.();
    expect(opened[0]).toBe(ref);
  });
  it('shows the labelled facts of a request before its revision', () => {
    const detailed = {
      ...ref,
      details: [
        { label: 'Destination', value: 'Public changelog' },
        { label: 'Draft', value: '42' },
      ],
    };
    const outstanding = { ...progress.outstanding, actionRefs: [detailed] };
    const model = profileProgressModel({ ...props, progress: { ...progress, outstanding } }, false, english);
    expect(model.requests[0]?.detail).toBe(
      `Destination: Public changelog · Draft: 42 · Revision ${ref.expectedRevision}`,
    );
  });
  it('keeps requests from a sleeping assistant counted and openable', () => {
    const opened: unknown[] = [];
    const asleep = { ...ref, canResolve: false };
    const blocker = { ...asleep, kind: 'blocker' as const, id: 'block' };
    const outstanding = { ...progress.outstanding, actionRefs: [asleep, blocker] };
    const model = profileProgressModel(
      { ...props, progress: { ...progress, outstanding }, openActionTarget: (item) => opened.push(item) },
      false,
      english,
    );
    expect(model.attention).toBe('1 needs you');
    expect(model.summary).toBe('3 completed today · 1 waiting');
    for (const request of model.requests) request.open?.();
    expect(opened).toEqual([asleep, blocker]);
  });
  it('shows the item but not an action without host support', () => {
    const html = renderToStaticMarkup(createElement(ProfileProgress, props));
    expect(html).toContain(ref.title);
    expect(html).toContain('3 completed today · 1 waiting');
    expect(html).not.toContain('Review request');
  });
  it.each(['partial', 'unavailable'] as const)('labels %s data without totals', (coverage) => {
    const html = renderToStaticMarkup(
      createElement(ProfileProgress, { ...props, progress: { ...progress, coverage } }),
    );
    expect(html).toContain('Progress data is ' + coverage);
    expect(html).not.toContain('Completed tasks');
    expect(html).not.toContain('2 in progress');
  });
});
