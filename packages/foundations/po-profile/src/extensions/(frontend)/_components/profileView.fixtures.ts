import type { ProfileOverview } from './profileViewTypes';

export const rhea: ProfileOverview = {
  name: 'rhea',
  displayName: 'Rhea',
  role: 'Systems architect',
  source: 'Personal',
  persona: [
    { file: 'SOUL.md', text: 'Keep the work small and verified. Explain trade-offs before changing direction.' },
  ],
  preset: 'copilot',
  domains: ['development'],
  checkIn: 'Every 6 hours',
  checkInPrompt: 'Check in on open work',
  voice: 'Karen',
  voiceRate: 175,
  timezone: 'Australia/Sydney',
  envKeys: ['BRAND'],
};
export const writer: ProfileOverview = {
  name: 'writer',
  displayName: 'Writer',
  role: 'Release notes and docs',
  source: 'This repository',
  readOnlyReason: 'Defined in this repository. Edit its profile files to make changes.',
};
export const inbox: ProfileOverview = {
  name: 'inbox-helper',
  displayName: 'Inbox helper',
  contact: 'inbox@example.com',
  source: 'Unsendbox',
  readOnlyReason: 'Managed by Unsendbox.',
};
export const workspaceProfiles: readonly ProfileOverview[] = [rhea, writer, inbox];
export const personalDefault = { name: rhea.name, displayName: rhea.displayName, source: 'Personal default' };
export const workspaceDefault = { name: inbox.name, displayName: inbox.displayName, source: 'Set by Unsendbox' };

/** Cloud references are qualified, never selected by display name. */
export const cloudProfiles = [
  { scope: 'member', id: 'rhea-private', displayName: 'Rhea', roleKey: 'privateRole' },
  { scope: 'org', id: 'rhea-team', displayName: 'Rhea', roleKey: 'orgRole' },
] as const;

/** Recorded-run fixtures, not inferred activity or live status. */
export const cloudRuns = [
  { id: 'run-1042', at: '2026-11-26T09:00:00Z', outcome: 'completed' },
  { id: 'run-1041', at: '2026-11-25T09:00:00Z', outcome: 'completed' },
] as const;
