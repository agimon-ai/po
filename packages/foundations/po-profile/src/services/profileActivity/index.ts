import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import { CALENDAR_CHECK_IN_SOURCE, PROFILE_ACTIVITY_SERVICE } from '../../constants/profileActivity';
import type {
  CalendarRootReader,
  ProfileActivity,
  ProfileTrustedAssistantStatusReader,
  ProfileSessionRef,
  ProfileSessionStatus,
  WakeRootReader,
} from './type';

/** Publish which open sessions use each profile, so management can guard deletes and show live status. */
export function createProfileActivity(): ProfileActivity {
  const bySession = new Map<string, { session: ProfileSessionRef; profile: string }>();
  return {
    set(session, profile) {
      if (profile === undefined) bySession.delete(session.sessionId);
      else bySession.set(session.sessionId, { session: { ...session }, profile });
    },
    remove(sessionId) {
      bySession.delete(sessionId);
    },
    sessions(profile) {
      return [...bySession.values()].filter((entry) => entry.profile === profile).map(({ session }) => session);
    },
  };
}

const earliest = (values: readonly number[]): number | undefined => (values.length ? Math.min(...values) : undefined);

const RETIRED_WAKE_EXTERNAL_IDS = new Set([
  CALENDAR_CHECK_IN_SOURCE.externalId,
  // po-assistant-terminology: ignore - persisted Calendar externalId
  'bot-routine-wake',
]);

/**
 * Each open session of the profile with whether it is an assistant, when its next check-in runs (from durable Wake
 * deadlines, independent of Calendar availability), and when its next other Calendar event is due. A `workspaceId`
 * keeps only that workspace's sessions.
 */
export async function profileSessionStatus(
  activity: ProfileActivity,
  calendar: CalendarRootReader | undefined,
  profile: string,
  workspaceId?: string,
  trustedAssistantStatus?: ProfileTrustedAssistantStatusReader,
  wake?: WakeRootReader,
): Promise<ProfileSessionStatus[]> {
  const sessions = activity.sessions(profile);
  return Promise.all(
    (workspaceId === undefined ? sessions : sessions.filter((session) => session.workspaceId === workspaceId)).map(
      async (session): Promise<ProfileSessionStatus> => {
        const { workspaceId: sessionWorkspaceId, sessionId, isTrustedAssistant } = session;
        const base = {
          sessionId,
          ...(sessionWorkspaceId === undefined ? {} : { workspaceId: sessionWorkspaceId }),
        };
        const hostTrustedAssistant =
          trustedAssistantStatus !== undefined
            ? await Promise.resolve(trustedAssistantStatus.isTrustedAssistant(base)).catch(() => undefined)
            : isTrustedAssistant !== undefined
              ? await Promise.resolve(isTrustedAssistant()).catch(() => undefined)
              : undefined;
        // po-assistant-terminology: ignore - wire field of the profile session status response
        if (sessionWorkspaceId === undefined) return { ...base, bot: hostTrustedAssistant === true };
        const root = calendar?.forOwner({ level: 'session', workspaceId: sessionWorkspaceId, sessionId });
        const trustedAssistant =
          hostTrustedAssistant ??
          // po-assistant-terminology: ignore - restated shape of Calendar's root, owned by po-calendar
          root?.botSession?.({ sessionId, workspaceId: sessionWorkspaceId }) !== undefined;
        const wakeDeadlines =
          trustedAssistant && wake
            ? await wake.deadlines({ workspaceId: sessionWorkspaceId, sessionId }).catch(() => undefined)
            : undefined;
        const nextCheckInAt = wakeDeadlines ? earliest(wakeDeadlines.map((entry) => entry.at)) : undefined;
        const schedule = trustedAssistant && root ? await root.ownedSchedule?.().catch(() => undefined) : undefined;
        const events: number[] = [];
        for (const event of schedule?.status === 'ok' ? schedule.events : []) {
          if (event.status !== 'active' || event.nextDueAt === null) continue;
          const isRetiredWake =
            event.source?.packageName === CALENDAR_CHECK_IN_SOURCE.packageName &&
            RETIRED_WAKE_EXTERNAL_IDS.has(event.source.externalId);
          if (!isRetiredWake) events.push(event.nextDueAt);
        }
        const nextEventAt = earliest(events);
        return {
          ...base,
          // po-assistant-terminology: ignore - wire field of the profile session status response
          bot: trustedAssistant,
          ...(nextCheckInAt === undefined ? {} : { nextCheckInAt }),
          ...(nextEventAt === undefined ? {} : { nextEventAt }),
        };
      },
    ),
  );
}

export const PROFILE_ACTIVITY_CONTRACT = defineServiceContract<ProfileActivity>()(PROFILE_ACTIVITY_SERVICE, {
  scope: 'host',
  description: 'Reports which profiles are active in sessions and check-ins on this host.',
});
