import type { t as translate } from '@agimon-ai/po-core/web';

import type {
  ManagementMemoryHit,
  ManagementProfileDetail,
  ManagementProfileStatus,
  ManagementProfileSummary,
} from '../../../types/profileManagement';
import { splitDomains } from '../_components/profileSectionTypes';
import {
  CHECK_IN_OPTIONS,
  type EditProfileValues,
  type LockedFieldKey,
  type LockedFields,
  profileTint,
  type SocialMemoryItem,
  type SocialProfileItem,
} from '../_components/profileSocialTypes';
import type { ProfileOverview, ProfileRow } from '../_components/profileViewTypes';

function sourceLabel(profile: ManagementProfileSummary, t: typeof translate): string {
  if (profile.origin === 'personal') return t('profile.source.personal', 'Personal');
  if (profile.origin === 'repository') return t('profile.source.repository', 'This repository');
  return profile.sourceId === 'unsendbox' ? 'Unsendbox' : profile.sourceId;
}

export function profileRow(profile: ManagementProfileSummary, t: typeof translate): ProfileRow {
  return {
    name: profile.name,
    displayName: profile.identity?.name ?? profile.name,
    icon: profile.identity?.icon,
    role: profile.identity?.role,
    source: sourceLabel(profile, t),
  };
}

function wakeLabel(period: string, t: typeof translate): string {
  const unit = period.at(-1);
  const count = Number(period.slice(0, -1));
  if (unit === 'm')
    return count === 1
      ? t('profile.wake.minute', 'Every {count} minute', { count })
      : t('profile.wake.minutes', 'Every {count} minutes', { count });
  if (unit === 'h')
    return count === 1
      ? t('profile.wake.hour', 'Every {count} hour', { count })
      : t('profile.wake.hours', 'Every {count} hours', { count });
  return count === 1
    ? t('profile.wake.day', 'Every {count} day', { count })
    : t('profile.wake.days', 'Every {count} days', { count });
}

export function profileOverview(
  detail: ManagementProfileDetail,
  t: typeof translate,
  row?: ManagementProfileSummary,
): ProfileOverview {
  return {
    ...profileRow(detail, t),
    icon: row?.identity?.icon,
    contact: detail.identity?.contact,
    persona: detail.persona
      .filter(({ file }) => file !== 'AGENTS.md')
      .map(({ file, text, truncated }) => ({
        file,
        text: truncated ? `${text}\n\nPreview shortened.` : text,
      })),
    playbook: detail.persona
      .filter(({ file }) => file === 'AGENTS.md')
      .map(({ text, truncated }) => (truncated ? `${text}\n\nPreview shortened.` : text))[0],
    preset: detail.preset,
    domains: detail.domains,
    checkIn: detail.wake
      ? wakeLabel(detail.wake.period, t)
      : t('profile.checkin.defaultFallback', 'Default fallback (1h)'),
    checkInPrompt: detail.wake?.prompt,
    voice: detail.voice?.voice,
    voiceRate: detail.voice?.rate,
    timezone: detail.timezone,
    envKeys: detail.envKeys,
    readOnlyReason:
      detail.origin === 'plugin'
        ? t('profile.source.managed', 'Managed by {source}.', { source: sourceLabel(detail, t) })
        : detail.origin === 'repository'
          ? t(
              'profile.source.repositoryReadOnly',
              'Defined in this repository. Edit its profile files to make changes.',
            )
          : detail.readOnlyReason
            ? t('profile.source.readOnly', 'This profile’s files cannot be edited here.')
            : undefined,
  };
}

function clock(at: number, locale: string): string {
  return new Date(at).toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' });
}

/** Today, tomorrow, or a weekday, with the time in the selected language. */
export function whenLabel(at: number, now: number, locale: string, t: typeof translate): string {
  const day = (time: number) => new Date(time).setHours(0, 0, 0, 0);
  const days = Math.round((day(at) - day(now)) / 86_400_000);
  const time = clock(at, locale);
  if (days <= 0) return t('profile.time.today', 'Today {time}', { time });
  if (days === 1) return t('profile.time.tomorrow', 'Tomorrow {time}', { time });
  return new Intl.DateTimeFormat(locale, { weekday: 'short', hour: 'numeric', minute: '2-digit' }).format(at);
}

export function ageLabel(at: number, now: number, locale: string, t: typeof translate): string {
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 1) return t('profile.time.justNow', 'Just now');
  const relative = new Intl.RelativeTimeFormat(locale, { style: 'short' });
  if (minutes < 60) return relative.format(-minutes, 'minute');
  if (minutes < 24 * 60) return relative.format(-Math.floor(minutes / 60), 'hour');
  if (minutes < 7 * 24 * 60) return relative.format(-Math.floor(minutes / (24 * 60)), 'day');
  return new Date(at).toLocaleDateString(locale, { month: 'short', day: 'numeric' });
}

export function memoryItem(hit: ManagementMemoryHit, locale: string, t: typeof translate): SocialMemoryItem {
  return {
    id: hit.id,
    text: hit.excerpt || hit.title,
    origin: hit.origin === 'manual' ? 'user' : 'learned',
    age: ageLabel(hit.updatedAt, Date.now(), locale, t),
  };
}

/** A strip entry needs only the summary; the selected profile adds its detail and live status. */
export function socialProfile(
  t: typeof translate,
  summary: ManagementProfileSummary,
  detail?: ManagementProfileDetail,
  status?: ManagementProfileStatus,
  locale = 'en',
): SocialProfileItem {
  const overview = detail ? profileOverview(detail, t, summary) : undefined;
  const persona = detail?.persona ?? [];
  const sessions = status?.sessions ?? [];
  const nextCheckInAt = Math.min(...sessions.flatMap(({ nextCheckInAt }) => (nextCheckInAt ? [nextCheckInAt] : [])));
  return {
    ...(overview ?? profileRow(summary, t)),
    objectives: detail?.objectives,
    routines: detail?.routines,
    // profile.md's body is the bio; the About tab shows the style files only.
    persona: overview?.persona?.filter(({ file }) => file !== 'profile.md'),
    // A strip entry only needs to know it is locked; the detail says why.
    readOnlyReason: overview
      ? overview.readOnlyReason
      : summary.readOnlyReason
        ? t('profile.source.locked', 'Read only')
        : undefined,
    bio: persona.find(({ file }) => file === 'profile.md')?.text.trim() ?? '',
    avatarTint: profileTint(summary.name),
    activeSummary: sessions.length
      ? sessions.length === 1
        ? t('profile.sessions.one', 'In {count} open chat', {
            count: new Intl.NumberFormat(locale).format(sessions.length),
          })
        : t('profile.sessions.many', 'In {count} open chats', {
            count: new Intl.NumberFormat(locale).format(sessions.length),
          })
      : undefined,
    activeSessionId: sessions[0]?.sessionId,
    checkInEnabled: detail?.wake !== undefined,
    checkInInterval: CHECK_IN_OPTIONS.find(({ periodMs }) => periodMs === detail?.wake?.periodMs)?.id,
    nextCheckIn: Number.isFinite(nextCheckInAt) ? whenLabel(nextCheckInAt, Date.now(), locale, t) : undefined,
    lockedFields: detail ? lockedFields(detail) : undefined,
    memories: [],
  };
}

const FIELD_SECTIONS: Readonly<
  Record<LockedFieldKey, { section: 'identity' | 'persona' | 'playbook' | 'settings'; file?: string }>
> = {
  displayName: { section: 'identity' },
  bio: { section: 'identity', file: 'profile.md' },
  voice: { section: 'identity' },
  voiceRate: { section: 'identity' },
  style: { section: 'persona', file: 'SOUL.md' },
  routine: { section: 'playbook', file: 'AGENTS.md' },
  domains: { section: 'settings' },
};

export function lockedFields(detail: ManagementProfileDetail): LockedFields {
  const locked: LockedFields = {};
  for (const [key, spec] of Object.entries(FIELD_SECTIONS) as [
    LockedFieldKey,
    (typeof FIELD_SECTIONS)[LockedFieldKey],
  ][]) {
    if (!detail.editableSections.includes(spec.section)) {
      locked[key] = { reason: 'locked' };
    } else if (spec.file && detail.persona.find(({ file }) => file === spec.file)?.truncated) {
      locked[key] = { reason: 'shortened', file: spec.file };
    }
  }
  return locked;
}

export function editsFor(detail: ManagementProfileDetail, profile: SocialProfileItem, values: EditProfileValues) {
  const locked = lockedFields(detail);
  const trim = (text: string) => text.trim() || null;
  const edits: { section: string; revision: string; values: Record<string, unknown> }[] = [];
  const push = (section: 'identity' | 'persona' | 'playbook' | 'settings', next: Record<string, unknown>) => {
    const revision = detail.revisions[section];
    if (Object.keys(next).length && revision && detail.editableSections.includes(section))
      edits.push({ section, revision, values: next });
  };
  const rate = trim(values.voiceRate);
  const voiceChanged =
    !locked.voice &&
    !locked.voiceRate &&
    (trim(values.voice) !== (detail.voice?.voice ?? null) || rate !== (detail.voice?.rate?.toString() ?? null));
  push('identity', {
    ...(!locked.displayName && trim(values.displayName) !== trim(profile.displayName)
      ? { name: trim(values.displayName) }
      : {}),
    ...(!locked.bio && trim(values.bio) !== trim(profile.bio) ? { bio: trim(values.bio) } : {}),
    ...(voiceChanged
      ? {
          voice:
            values.voice.trim() || rate
              ? {
                  ...(values.voice.trim() ? { voice: values.voice.trim() } : {}),
                  ...(rate ? { rate: Number(rate) } : {}),
                }
              : null,
        }
      : {}),
  });
  const style = profile.persona?.find(({ file }) => file === 'SOUL.md')?.text ?? '';
  if (!locked.style && values.style.trim() !== style.trim()) push('persona', { text: values.style });
  if (!locked.routine && values.routine.trim() !== (profile.playbook ?? '').trim())
    push('playbook', { text: values.routine });
  if (!locked.domains && trim(values.domains) !== trim(detail.domains?.join(', ') ?? ''))
    push('settings', { domains: values.domains.trim() ? splitDomains(values.domains) : null });
  return edits;
}
