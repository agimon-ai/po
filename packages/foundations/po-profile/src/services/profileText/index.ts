import type { AgentProfile } from '@agimon-ai/po-config/profiles';
import { formatMessage } from '@agimon-ai/po-core/locale';

const english = (_key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
  formatMessage(fallback, vars);

/** Footer status key the cockpit's profile axis reads. */
interface SelectItem {
  value: string;
  label: string;
  description?: string;
  icon?: string;
}

export const PROFILE_STATUS_KEY = 'po-profile';

/** Identity this package registers voice capabilities under. */
export const PROFILE_SOURCE = '@agimon-ai/po-profile';

/** The command a queued voice switch invokes, and the reload handoff kind it parks. */
export const PROFILE_COMMAND = 'profile';

/**
 * The published axis content: the active profile's name, empty while
 * profiles exist with none active, and undefined to withhold the status so
 * the cockpit keeps the axis off the bar entirely.
 */
export function profileStatus(current: string | undefined, hasProfiles: boolean): string | undefined {
  if (current) return current;
  return hasProfiles ? '' : undefined;
}

/** What a person reads for a profile: its declared display name, otherwise the profile name. */
export function profileLabel(profile: AgentProfile): string {
  return profile.identity?.name || profile.name;
}

/**
 * Rows for the single-select profile picker. A client answers with the label, so a display name two
 * profiles share, or one that reads as None, carries the profile name to stay unique.
 */
export function profileItems(profiles: AgentProfile[], t = english): SelectItem[] {
  const none = t('profile.ui.none', 'None');
  const labels = profiles.map(profileLabel);
  return [
    { value: '', label: none },
    ...profiles.map((profile, index) => {
      const label = labels[index] ?? profile.name;
      const unique = label !== none && labels.indexOf(label) === labels.lastIndexOf(label);
      return {
        value: profile.name,
        label: unique ? label : `${label} (${profile.name})`,
        description: profileDescription(profile),
        ...(profile.identity?.icon ? { icon: profile.identity.icon } : {}),
      };
    }),
  ];
}

/** The role and contact a profile declares, otherwise its persona source and environment keys. */
export function profileDescription(profile: AgentProfile): string {
  const presented = [profile.identity?.role, profile.identity?.contact].filter(Boolean).join(' · ');
  if (presented) return presented;
  const environmentKeys = Object.keys(profile.env).sort();
  return environmentKeys.length > 0 ? `${profile.persona} (env: ${environmentKeys.join(', ')})` : profile.persona;
}

/** Shown when the picked profile is already active. */
export function profileSummary(profile: AgentProfile): string {
  const environmentKeys = Object.keys(profile.env).sort();
  return [
    `Profile ${profile.name}`,
    `Persona: ${profile.persona}`,
    `Env: ${environmentKeys.join(', ') || '(none)'}`,
    'Already loaded.',
  ].join('\n');
}

export function profileTitle(current?: string, t = english): string {
  return t('profile.command.title', 'Profile (current: {profile})', {
    profile: current ?? t('profile.ui.none', 'None'),
  });
}
