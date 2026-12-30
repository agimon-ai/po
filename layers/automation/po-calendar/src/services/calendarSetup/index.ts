import { canonicalCalendarJson } from '../../schemas/calendar';
import type { CalendarEvent } from '../../types/calendar';
import type { CalendarSetupInput, CalendarSetupResult } from './type';

/** A pinned workflow can launch directly from its owning session, never from a substitute receiver. */
export function calendarWorkflowLauncher(
  { workflow, target, owner, centralJob }: Pick<CalendarEvent, 'workflow' | 'target' | 'owner' | 'centralJob'>,
  hostId: string,
): string | undefined {
  if (
    !workflow ||
    target.kind !== 'newSession' ||
    owner.level !== 'session' ||
    owner.workspaceId !== target.workspaceId ||
    (owner.hostId !== undefined && owner.hostId !== hostId) ||
    (target.hostId !== undefined && target.hostId !== hostId) ||
    (centralJob && (centralJob.portable || centralJob.origin.hostId !== hostId))
  )
    return undefined;
  return owner.sessionId;
}

const localPath = (value: unknown): boolean => {
  if (typeof value === 'string') return /^(?:\/|[a-z]:[\\/]|\\\\|~[\\/])/iu.test(value);
  if (value && typeof value === 'object') return Object.values(value).some(localPath);
  return false;
};

/** Hash applied host metadata, never a profile name or a fresh read of configuration files. */
export async function calendarSetup({ runtime, profile, settings }: CalendarSetupInput): Promise<CalendarSetupResult> {
  if (!runtime.packages.length || runtime.packages.some((entry) => !entry.contentRevision))
    throw new Error('The loaded package implementations cannot establish Calendar compatibility.');
  if (runtime.selection.profile !== (profile.profileName ?? null))
    throw new Error('The applied Calendar profile changed.');
  const assignment = {
    ...(profile.profileName ? { profile: profile.profileName } : {}),
    preset: runtime.selection.preset,
    domains: [...runtime.selection.domains],
    modes: [...runtime.selection.modes],
  };
  // Profile runtime metadata contains declared nonsecret env and references, never resolved secret values.
  const metadata = {
    env: profile.env,
    integration: profile.integration,
    secrets: profile.secrets,
    settings,
  };
  const bytes = new TextEncoder().encode(
    canonicalCalendarJson({
      version: 1,
      assignment,
      layers: runtime.selection.activeLayers,
      packages: runtime.packages.map(canonicalCalendarJson).sort(),
      capabilities: runtime.capabilities.map(canonicalCalendarJson).sort(),
      persona: runtime.persona,
      metadata,
    }),
  );
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return {
    digest: Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join(''),
    portable: !!profile.profileName && !localPath(metadata),
    assignment,
  };
}
