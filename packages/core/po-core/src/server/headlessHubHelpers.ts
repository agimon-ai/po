import { Result } from 'effect';
import { Base64 } from 'effect/encoding';

import { AGENT_SETTLED_ENTRY_TYPE } from '../constants/agentSettled';
import type {
  PoHubDormantSession,
  PoHubSessionReviveOptions,
  PoHubSessionScope,
  PoHubSessionService,
  PoSessionAssistant,
  PoSessionIdentity,
} from '../exports/hubChannel';
import { parsePoSessionReviveOptions } from '../exports/hubChannel';
import { assistantCardLabel, type AssistantIdentityFacts, parseStoredAssistant } from '../exports/hubChannel';
import { PROFILE_ICON_MAX_DATA_URL_LENGTH, PROFILE_ICON_MIME_TYPES } from '../schemas/profileIdentity';
import { normalizeSessionGroupName } from '../schemas/sessionProtocol';
import type { HeadlessSessionHost } from '../systems/main/types/headlessSessionHost';
import type { HeadlessHubSession } from './headlessHubTypes';

export const AUTHORIZATION_HEADER = 'authorization';
export const CHANNEL_PRIORITY = { host: 0, workspace: 1, session: 2 } as const;
export const ICON_VERSION_LENGTH = 12;
export const ICON_DATA_URL = /^data:([a-z/+.-]+);base64,([A-Za-z0-9+/=]+)$/u;

export function parseAvatarIcon(
  icon: string | undefined,
): { readonly dataUrl: string; readonly mimeType: string; readonly bytes: Uint8Array } | undefined {
  if (typeof icon !== 'string' || icon.length === 0 || icon.length > PROFILE_ICON_MAX_DATA_URL_LENGTH) {
    return undefined;
  }
  const match = ICON_DATA_URL.exec(icon);
  const mimeType = match?.[1];
  if (match === null || !(PROFILE_ICON_MIME_TYPES as readonly string[]).includes(mimeType ?? '')) return undefined;
  const bytes = Result.getOrUndefined(Base64.decodeLenient(match[2]!));
  return bytes && { dataUrl: icon, mimeType: mimeType!, bytes };
}
/** A rail line, not a log: a longer label is cut to this. */
export const MAX_ACTIVITY_LABEL = 80;
/** A peer card line, not a report: a longer summary is cut to this. */
export const MAX_SESSION_SUMMARY = 160;
export const MEMBER_STATUS_TTL_MS = 4 * 60 * 60 * 1000;
// oxlint-disable-next-line no-control-regex -- Summaries are one display line; control bytes become spaces.
export const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/gu;
/** `@session:<token>` where an `@` starts the text or follows whitespace, as the composer writes it. */
export const SESSION_MENTION = /(?<=^|\s)@session:([A-Za-z0-9_-]+)/gu;
/** Each of a session's active and expired mention lists keeps at most this many, dropping the oldest. */
export const MAX_SESSION_MENTIONS = 64;
export const MAX_SESSION_ID_LENGTH = 256;

/** Read only write-time proof of prior work. Missing coverage is not an empty history. */
export async function storedHistory(
  host: HeadlessSessionHost,
  onNotice?: (message: string) => void,
): Promise<{
  everPrompted: boolean;
  lastSettledAt?: string;
}> {
  let settledAt: string | undefined;
  try {
    const snapshot = await host.runtime.customSnapshot(AGENT_SETTLED_ENTRY_TYPE);
    const data = snapshot.entry?.data as { timestamp?: unknown } | undefined;
    if (snapshot.available && typeof data?.timestamp === 'number' && Number.isFinite(data.timestamp)) {
      const date = new Date(data.timestamp);
      if (Number.isFinite(date.getTime())) settledAt = date.toISOString();
    }
  } catch (error) {
    onNotice?.(`Session settled marker could not be read: ${String(error)}`);
  }
  if (settledAt !== undefined) return { everPrompted: true, lastSettledAt: settledAt };
  try {
    const statistics = await host.runtime.readResumeStatistics();
    if (statistics && statistics.messageCount > 0) return { everPrompted: true };
  } catch (error) {
    onNotice?.(`Session resume statistics could not be read: ${String(error)}`);
  }
  return { everPrompted: false };
}

/** The groups a resumed session was saved with. Sessions from before groups existed have none. */
export async function storedGroups(host: HeadlessSessionHost, onNotice?: (message: string) => void): Promise<string[]> {
  try {
    const { groups } = (await host.runtime.readSessionMetadata()) as {
      groups?: unknown;
    };
    return Array.isArray(groups)
      ? [
          ...new Set(
            groups
              .filter((group): group is string => typeof group === 'string')
              .map(normalizeSessionGroupName)
              .filter((group) => group !== ''),
          ),
        ]
      : [];
  } catch (error) {
    // The session still opens; it just starts outside its groups until they are set again.
    onNotice?.(`Session groups could not be read: ${String(error)}`);
    return [];
  }
}
/** The mentions a resumed session was saved with, ids only. Sessions from before mentions were saved have none. */
export async function storedMentions(
  host: HeadlessSessionHost,
  onNotice?: (message: string) => void,
): Promise<{ active: string[]; expired: string[] }> {
  const ids = (value: unknown): string[] =>
    Array.isArray(value)
      ? value
          .filter((id): id is string => typeof id === 'string' && id !== '' && id.length <= MAX_SESSION_ID_LENGTH)
          .slice(-MAX_SESSION_MENTIONS)
      : [];
  try {
    const { mentions } = (await host.runtime.readSessionMetadata()) as {
      mentions?: { active?: unknown; expired?: unknown } | null;
    };
    return { active: ids(mentions?.active), expired: ids(mentions?.expired) };
  } catch (error) {
    // The session still opens; the person mentions a session again to reach it.
    onNotice?.(`Session mentions could not be read: ${String(error)}`);
    return { active: [], expired: [] };
  }
}
/** The bot marker a resumed session was saved with. A read failure leaves it an ordinary session. */
export async function storedAssistant(
  host: HeadlessSessionHost,
  onNotice?: (message: string) => void,
  reconcile?: { settings: PoSessionAssistant | null; revision: number; expectedRevision?: number },
  signal?: AbortSignal,
): Promise<{ bot?: PoSessionAssistant; botRevision?: number }> {
  try {
    const stored = (await host.runtime.readSessionMetadata()) as {
      bot?: unknown;
      botRevision?: unknown;
    };
    let bot = parseStoredAssistant(stored.bot);
    let botRevision = typeof stored.botRevision === 'number' ? stored.botRevision : 0;
    if (reconcile) {
      if (reconcile.expectedRevision !== undefined && reconcile.expectedRevision !== botRevision)
        throw new Error('The assistant settings changed before the role change.');
      while (botRevision < reconcile.revision) {
        signal?.throwIfAborted();
        const result = await host.runtime.setAssistant({ bot: reconcile.settings, expectedRevision: botRevision });
        if (!result.ok || result.revision !== botRevision + 1)
          throw new Error('The assistant settings changed during startup.');
        botRevision = result.revision;
        bot = reconcile.settings ?? undefined;
      }
    }
    return bot === undefined ? { botRevision } : { bot, botRevision };
  } catch (error) {
    if (reconcile) throw error;
    onNotice?.(`Session trusted assistant marker could not be read: ${String(error)}`);
    return {};
  }
}
/** One card label per assistant. An ordinary session has none, so cards keep its title. */
export function labelField(session: AssistantIdentityFacts): { assistantLabel?: string } {
  const assistantLabel = assistantCardLabel(session);
  return assistantLabel === undefined ? {} : { assistantLabel };
}
/** Saved sessions with the name and position a card shows for them. */
export function labelledDormant(
  records: readonly PoHubDormantSession[],
  identities: ReadonlyMap<string, PoSessionIdentity>,
): readonly PoHubDormantSession[] {
  return records.map((record) => {
    const identity = identities.get(record.sessionId);
    return { ...record, ...labelField(identity === undefined ? record : { ...record, identity }) };
  });
}
export function scopeOf(session: HeadlessHubSession): PoHubSessionScope {
  return {
    sessionId: session.id,
    ...(session.name === '' ? {} : { name: session.name }),
    ...labelField(session),
    ...(session.workspaceId === undefined ? {} : { workspaceId: session.workspaceId }),
    ...(session.parentSessionId === undefined ? {} : { parentSessionId: session.parentSessionId }),
    cwd: session.cwd,
    ...(session.environment === undefined ? {} : { environment: session.environment }),
    ...(session.host.sessionContext === undefined ? {} : { sessionContext: session.host.sessionContext }),
    ...(session.bot === undefined ? {} : { bot: { ...session.bot } }),
  };
}

export async function relayHubRevive(
  id: string,
  reviveOptions: PoHubSessionReviveOptions | undefined,
  reviveSession: NonNullable<PoHubSessionService['revive']>,
  waitForWake: () => Promise<void>,
) {
  if (reviveOptions === undefined) {
    await waitForWake();
    return reviveSession(id);
  }
  const parsed = parsePoSessionReviveOptions(reviveOptions);
  if (parsed === undefined) throw new TypeError('Invalid revive options.');
  // Only the dedicated HTTP endpoint checks interaction rights and gates apply with step-up.
  // Older channel hosts ignore unknown options and would wake the session on a check.
  if (parsed.recovery) throw new TypeError('Use the session recovery endpoint.');
  await waitForWake();
  return reviveSession(id, parsed);
}
