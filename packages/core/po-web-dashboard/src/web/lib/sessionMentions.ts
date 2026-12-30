import { resolveSessionMention, sessionMentionSlug, sessionMentionToken } from '@agimon-ai/po-core/hubChannel';

import type { CompletionItem } from './composerCompletion';

/** A session as an `@` mention offers it, by its id on its own computer. */
export interface MentionableSession {
  id: string;
  name: string;
  /** An assistant's name and position; the reference itself still uses the session title. */
  assistant?: { name: string; role: string };
  /** Status copy shown beside the suggestion, such as "running". */
  detail: string;
  /** Workspace name; absent for Home and workspace-free sessions. */
  workspace?: string;
  workspaceId?: string;
}

/** The scheme a session reference carries in a message: `@session:<token>`. */
export const SESSION_REFERENCE_SCHEME = 'session:';

const MAX_SESSION_SUGGESTIONS = 5;
/** Id characters that tell two same-named sessions in one workspace apart. */
const SHORT_ID_LENGTH = 6;
const UNTITLED = 'Untitled';

/** The session a `session:<token>` reference names: an exact id, a unique slug, or `<slug>-<id prefix>`. */
export function resolveSessionReference(
  reference: string,
  sessions: readonly MentionableSession[],
): MentionableSession | undefined {
  if (!reference.startsWith(SESSION_REFERENCE_SCHEME)) return undefined;
  const id = resolveSessionMention(reference.slice(SESSION_REFERENCE_SCHEME.length), sessions);
  return sessions.find((session) => session.id === id);
}

function sameName(one: MentionableSession, two: MentionableSession): boolean {
  const slug = sessionMentionSlug(one.name);
  return (
    one.name.trim().toLowerCase() === two.name.trim().toLowerCase() ||
    (slug !== '' && slug === sessionMentionSlug(two.name))
  );
}

/**
 * The sessions an `@` query suggests, before files, each led by its name. A query matches `session:<token>` from its
 * start, so `@s` and `@session:g` both narrow, or the name or token anywhere, so `@notes` finds "Release notes".
 */
export function sessionCompletions(sessions: readonly MentionableSession[], query: string): CompletionItem[] {
  const needle = query.toLowerCase();
  const bare = needle.startsWith(SESSION_REFERENCE_SCHEME) ? needle.slice(SESSION_REFERENCE_SCHEME.length) : needle;
  return sessions
    .flatMap((session) => {
      const token = sessionMentionToken(session, sessions);
      const reference = `${SESSION_REFERENCE_SCHEME}${token}`;
      const label = session.assistant?.name ?? (session.name.trim() || UNTITLED);
      const words = [label, session.assistant?.role, session.name, token].join(' ').toLowerCase();
      if (!reference.startsWith(needle) && (bare === '' || !words.includes(bare))) return [];
      // Name and workspace already tell sessions apart; only a true twin needs part of its id.
      const twin = sessions.some(
        (other) => other !== session && other.workspaceId === session.workspaceId && sameName(other, session),
      );
      const shortId = session.id
        .replace(/[^a-z0-9]/giu, '')
        .slice(0, SHORT_ID_LENGTH)
        .toLowerCase();
      const detail = [
        session.assistant?.role ?? 'Session',
        session.workspace,
        session.detail,
        twin ? `#${shortId}` : undefined,
      ]
        .filter((part) => part !== undefined && part !== '')
        .join(' · ');
      return [{ insert: `@${reference} `, label, detail }];
    })
    .slice(0, MAX_SESSION_SUGGESTIONS);
}
