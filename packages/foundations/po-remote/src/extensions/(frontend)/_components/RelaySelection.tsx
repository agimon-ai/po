import type { AccountRelayScope } from '@agimon-ai/po-core/protocol';
import { useT } from '@agimon-ai/po-core/web';
import { Button } from '@agimon-ai/po-web-components';
import { useState } from 'react';

import type { RelayReview } from '../_lib/relayGrant';
import { actionKeys, additions, selectSessions } from '../_lib/relaySelection';

export function RelaySelection({
  page,
  review,
  scope,
  saved,
  edit,
  expandedWorkspace,
}: {
  page: 'work' | 'review' | 'permissions' | 'overview';
  review: RelayReview;
  scope: AccountRelayScope;
  saved?: AccountRelayScope;
  edit: (scope: AccountRelayScope) => void;
  expandedWorkspace?: string;
}) {
  const t = useT();
  const [expanded, expand] = useState(expandedWorkspace);
  const actions = {
    view: t('remote.grant.view', 'View sessions'),
    send: t('remote.grant.send', 'Send messages'),
    start: t('remote.grant.start', 'Start sessions in selected workspaces'),
    reviewApprovals: t('remote.grant.approve', 'Review approvals you can already decide'),
  };
  const inventory = review.workspaces;
  const count = scope.workspaces.reduce((n, w) => n + w.sessionIds.length, 0);
  const total = inventory.reduce((n, w) => n + w.sessions.length, 0);
  const excluded: string[] = [];
  const rows = inventory.map(({ workspaceId, name, sessions }) => {
    const ids = scope.workspaces.find((w) => w.workspaceId === workspaceId)?.sessionIds ?? [];
    const all = !!sessions.length && ids.length === sessions.length;
    const label = inventory.some((w) => w.workspaceId !== workspaceId && w.name === name)
      ? name + ' (' + workspaceId + ')'
      : name;
    function sessionTitle(s: (typeof sessions)[number]) {
      return sessions.some((other) => other.sessionId !== s.sessionId && other.title === s.title)
        ? s.title + ' (' + s.sessionId + ')'
        : s.title;
    }
    if (ids.length) for (const s of sessions) if (!ids.includes(s.sessionId)) excluded.push(sessionTitle(s));
    return (
      <div key={workspaceId}>
        <div className="flex items-center justify-between gap-2">
          <label className="flex items-center gap-2">
            {page === 'work' && (
              <input
                type="checkbox"
                disabled={!sessions.length}
                checked={all}
                ref={(node) => {
                  if (node) node.indeterminate = !!ids.length && !all;
                }}
                onChange={() => edit(selectSessions(scope, workspaceId, all ? [] : sessions.map((s) => s.sessionId)))}
              />
            )}
            {label} ·{' '}
            {ids.length
              ? t('remote.grant.fraction', '{count} of {total}', {
                  count: String(ids.length),
                  total: String(sessions.length),
                })
              : t('remote.grant.local', 'Local only')}
          </label>
          {page === 'work' && (
            <Button
              variant="ghost"
              aria-expanded={expanded === workspaceId}
              disabled={!sessions.length}
              onClick={() => expand(expanded === workspaceId ? undefined : workspaceId)}
            >
              {expanded === workspaceId ? t('remote.grant.hide', 'Hide') : t('remote.grant.sessions', 'Sessions')}
            </Button>
          )}
        </div>
        {page === 'work' &&
          expanded === workspaceId &&
          sessions.map((s) => (
            <label key={s.sessionId} className="flex min-h-11 items-center gap-2 pl-6">
              <input
                type="checkbox"
                checked={ids.includes(s.sessionId)}
                onChange={() =>
                  edit(
                    selectSessions(
                      scope,
                      workspaceId,
                      ids.includes(s.sessionId) ? ids.filter((id) => id !== s.sessionId) : [...ids, s.sessionId],
                    ),
                  )
                }
              />
              {sessionTitle(s)}
            </label>
          ))}
      </div>
    );
  });
  function diff(next: AccountRelayScope, previous: AccountRelayScope) {
    const changes = additions(next, previous);
    return (
      [
        ...changes.workspaces.map(({ workspaceId, sessionIds }) => {
          const workspace = inventory.find((w) => w.workspaceId === workspaceId);
          return (
            (workspace?.name ?? workspaceId) +
            ' (' +
            workspaceId +
            '): ' +
            sessionIds
              .map((id) => {
                const item = workspace?.sessions.find((s) => s.sessionId === id);
                return item ? item.title + ' (' + id + ')' : id;
              })
              .join(', ')
          );
        }),
        ...changes.actions.map((key) => actions[key]),
      ].join('; ') || t('remote.grant.none', 'None')
    );
  }
  return (
    <>
      {page !== 'permissions' && (
        <>
          <p className="font-medium">
            {t('remote.grant.count', '{count} of {total} sessions · {workspaces} workspaces', {
              count: String(count),
              total: String(total),
              workspaces: String(scope.workspaces.length),
            })}
          </p>
          {rows}
          {!total && <p>{t('remote.grant.empty', 'No local sessions available.')}</p>}
          <p>
            {t('remote.grant.excluded', 'Excluded: {list}. New local sessions stay local.', {
              list: excluded.join(', ') || t('remote.grant.noExcluded', 'None within selected workspaces'),
            })}
          </p>
        </>
      )}
      {page !== 'work' && (
        <>
          <div>
            {actionKeys.map((key) =>
              page === 'permissions' ? (
                <label key={key} className="flex min-h-11 items-center gap-2">
                  <input type="checkbox" checked={scope[key]} onChange={() => edit({ ...scope, [key]: !scope[key] })} />
                  {actions[key]}
                </label>
              ) : (
                <p key={key}>
                  {scope[key] ? t('remote.grant.allowed', 'Allowed') : t('remote.grant.off', 'Off')} · {actions[key]}
                </p>
              ),
            )}
          </div>
          {page === 'permissions' && !scope.view && (
            <p>{t('remote.grant.required', 'Select View sessions to continue.')}</p>
          )}
          <span className="rounded-md bg-po-bg px-2 py-1">
            {t('remote.grant.provider', 'Provider status · Read only')}
          </span>
          <p>
            {t(
              'remote.grant.protected',
              'Always protected: workspace settings, provider logins and secrets, device, account and network administration, and changes to remote access.',
            )}
          </p>
        </>
      )}
      {page === 'review' && (
        <>
          {saved && (
            <>
              <p>{t('remote.grant.added', 'Added: {list}', { list: diff(scope, saved) })}</p>
              <p>{t('remote.grant.removed', 'Removed: {list}', { list: diff(saved, scope) })}</p>
            </>
          )}
          <p>
            {t(
              'remote.grant.disclosure',
              'Po Cloud can read traffic forwarded through this relay. Unlike direct encrypted pairing, this connection is not end-to-end encrypted. Your team does not gain control.',
            )}
          </p>
        </>
      )}
    </>
  );
}
