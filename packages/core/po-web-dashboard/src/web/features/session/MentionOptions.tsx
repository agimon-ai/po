import { t, useT } from '@agimon-ai/po-core/web';
import { OptionRow } from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { useEffect, useRef, useState } from 'react';

import { fileCompletions, type CompletionItem, MAX_COMPLETION_ITEMS } from '../../lib/composerCompletion';
import { fileLinkMentions } from '../../lib/composition';
import { dashboardLogger } from '../../lib/dashboardLogger';
import { splitHostId } from '../../lib/hostIdentity';
import { listLaunchProfiles, searchSessionFiles } from '../../lib/hubApi';
import { sessionCompletions } from '../../lib/sessionMentions';
import { readSharingRoster, requestSharing, type SharingAccess, type SharingPerson } from '../../lib/sessionSharing';
import type { Collaboration } from '../../stores/collaborationStore';
import { hasOtherSessionActor, railSummaries } from '../../stores/railSummaryStore';
import { mentionableSessions, sessionsStore } from '../../stores/sessionsStore';
import { workspacesStore } from '../../stores/workspacesStore';

/** A team account is not a shared session. Resolve team-wide access against the actual roster. */
export function useOtherSessionMember(room: Collaboration | undefined) {
  const summary = useStore(railSummaries, (state) => room && state.get(room.sessionId));
  const id = room?.sessionId;
  const workspace = useStore(sessionsStore, (state) => id && state.byId[id]?.summary.workspaceId);
  const shared = !!room && hasOtherSessionActor(summary, room.actorId);
  const [verified, setVerified] = useState<string>();
  const key = JSON.stringify([id, room?.actorId, room?.audienceRevision, workspace, summary?.hostMode]);
  useEffect(() => {
    if (!id || !workspace || !summary || summary.hostMode === 'personal' || shared) return;
    const controller = new AbortController();
    const { signal } = controller;
    void requestSharing(id, workspace, undefined, signal)
      .then(async (access) => {
        if (!access.owner?.org || signal.aborted) return false;
        if (access.level !== 'own') return true;
        if (access.visibility !== 'team' && !access.interact.length && !access.view?.length) return false;
        const roster = await readSharingRoster(splitHostId(id)?.hostId, access.owner, signal);
        const grants = new Set([...access.interact, ...(access.view ?? [])]);
        return roster.people.some(
          (person) =>
            !person.you &&
            person.subject !== access.owner?.subject &&
            (access.visibility === 'team' || grants.has(person.subject)),
        );
      })
      .catch(() => false)
      .then((found) => {
        if (!signal.aborted) setVerified(found ? key : undefined);
      });
    return () => controller.abort();
  }, [id, workspace, summary, shared, key]);
  return shared || verified === key;
}

export function mentionGroups(
  query: string,
  peopleOnly: boolean,
  directory: { access: SharingAccess; people: readonly SharingPerson[] } | undefined,
  profiles: readonly string[],
  sessions: CompletionItem[],
  files: CompletionItem[],
) {
  // A display name must not be able to insert a session read grant.
  const matches = (name: string) =>
    !/(?:^|@)session:|[\r\n]/iu.test(name) && name.toLowerCase().includes(query.toLowerCase());
  const inside: CompletionItem[] = [];
  const outside: CompletionItem[] = [];
  if (directory) {
    const { access, people } = directory;
    const granted = new Set([access.owner?.subject, ...access.interact, ...(access.view ?? [])]);
    for (const person of people) {
      if (person.you || !person.name.trim() || !matches(person.name)) continue;
      const member = access.visibility === 'team' || granted.has(person.subject);
      (member ? inside : outside).push({
        label: person.name,
        ...(member && access.owner?.issuer
          ? { recipientId: JSON.stringify([access.owner.issuer, person.subject]) }
          : {}),
        insert: '@' + person.name + ' ',
        detail: member
          ? t('webDashboard.mention.access', 'Already has access')
          : t(
              'webDashboard.mention.outside',
              "Can't see this session · Mentioning never grants access · No notification sent",
            ),
      });
    }
  }
  const groups: [string, CompletionItem[]][] = [
    [t('webDashboard.mention.inside', 'In this session'), inside],
    [t('webDashboard.mention.teammates', 'Teammates (not in room)'), outside],
    [
      t('webDashboard.mention.profiles', 'Profiles'),
      profiles.filter(matches).map((name) => ({
        label: name,
        insert: '@' + name + ' ',
        detail: peopleOnly
          ? t('webDashboard.mention.plain', 'Plain text only')
          : t('webDashboard.mention.ask', 'Ask once'),
      })),
    ],
    [
      t('webDashboard.mention.sessions', 'Sessions'),
      sessions.map((item) => ({
        ...item,
        detail: [
          item.detail,
          peopleOnly
            ? t('webDashboard.mention.private', 'Plain text only · No access shared')
            : t('webDashboard.mention.read', 'Shares read access with the assistant'),
        ]
          .filter(Boolean)
          .join(' · '),
      })),
    ],
    [t('webDashboard.mention.files', 'Files'), files],
  ];
  // Reserve space for later groups even when the roster alone fills the list.
  let remaining = MAX_COMPLETION_ITEMS;
  let count = groups.filter(([, items]) => items.length).length;
  return groups.flatMap(([group, items]) => {
    if (!items.length) return [];
    const rows = items.slice(0, Math.floor(remaining / count)).map((item) => ({ ...item, group }));
    remaining -= rows.length;
    count--;
    return rows;
  });
}

export function watchMentions(id: string, query: string, peopleOnly: boolean, show: (items: CompletionItem[]) => void) {
  const controller = new AbortController();
  const { signal } = controller;
  const workspace = sessionsStore.state.byId[id]?.summary.workspaceId;
  const host = splitHostId(id)?.hostId;
  const sessions = sessionCompletions(
    mentionableSessions(sessionsStore.state, workspacesStore.state.byId, id, Date.now()),
    query,
  );
  let directory: Parameters<typeof mentionGroups>[2];
  let profiles: string[] = [];
  let files: CompletionItem[] = [];
  function publish() {
    if (!signal.aborted) show(mentionGroups(query, peopleOnly, directory, profiles, sessions, files));
  }
  publish();
  const timer = setTimeout(() => {
    if (workspace)
      void requestSharing(id, workspace, undefined, signal)
        .then(async (access) => {
          if (!access.owner?.org || signal.aborted) return;
          const { people } = await readSharingRoster(host, access.owner, signal);
          directory = { access, people };
          publish();
        })
        // The roster only adds people rows; profiles, sessions and files still complete without it.
        .catch((error: unknown) => {
          if (!signal.aborted) {
            dashboardLogger.warn('Mention roster unavailable; completing without people.', { error });
          }
        });
    void listLaunchProfiles(workspace, signal, host).then((catalog) => {
      profiles = catalog.profiles.map((p) => p.name);
      publish();
    });
    // Never send a protected token to file search or plugin completions.
    void searchSessionFiles(id, peopleOnly ? '' : query).then((paths) => {
      if (signal.aborted) return;
      files = peopleOnly
        ? fileCompletions(paths.filter((path) => path.toLowerCase().includes(query.toLowerCase())))
        : fileCompletions(paths, fileLinkMentions(id, query));
      publish();
    });
  }, 300);
  return () => {
    controller.abort();
    clearTimeout(timer);
  };
}

export function MentionOptions({
  items,
  selected,
  select,
  accept,
  embedded = false,
}: {
  items: CompletionItem[];
  selected: number;
  select: (index: number) => void;
  accept: (index: number) => void;
  /** Inside a surface that already frames and scrolls it (the composer popover), so it adds neither. */
  embedded?: boolean;
}) {
  const t = useT();
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    list.current?.querySelector('[aria-selected=true]')?.scrollIntoView?.({ block: 'nearest' });
  }, [selected]);
  const groups = Array.from(
    new Set(items.map((item) => item.group)),
    (group) => [group, items.filter((row) => row.group === group)] as const,
  );
  return (
    <div
      ref={list}
      id="composer-mentions"
      role="listbox"
      aria-label={t('webDashboard.mention.label', 'Mention')}
      className={
        embedded ? 'p-1.5' : 'max-h-128 overflow-auto rounded-xl border border-po-border bg-po-panel p-2 shadow-lg'
      }
    >
      {!items.length && (
        <p className="p-3">{t('webDashboard.mention.empty', 'No matches. Press Escape to keep writing.')}</p>
      )}
      {Array.from(groups, ([group, rows]) => (
        <div key={group} role="group" aria-label={group}>
          <div className="px-3 pt-2 font-semibold">{group}</div>
          {rows.map((item) => {
            const i = items.indexOf(item);
            return (
              // prefer-shared-primitive: ignore -- this already is the shared OptionRow; role="option" only gives it listbox semantics.
              <OptionRow
                key={i}
                id={'composer-mention-' + String(i)}
                role="option"
                aria-selected={i === selected}
                active={i === selected}
                data-testid={'composer-completion-item-' + String(i)}
                onMouseEnter={() => select(i)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => accept(i)}
                className="block w-full rounded-lg px-3 py-2 text-left whitespace-normal"
              >
                <span className="mr-3 text-lg">{item.label}</span>
                {item.detail}
              </OptionRow>
            );
          })}
        </div>
      ))}
    </div>
  );
}
