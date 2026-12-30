import {
  MAX_SESSION_GROUP_LENGTH,
  MAX_SESSION_GROUPS,
  normalizeSessionGroupName,
} from '@agimon-ai/po-core/sessionProtocol';
import { useT, type SessionGroupBulkResult } from '@agimon-ai/po-core/web';
import {
  Badge,
  Button,
  Checkbox,
  CloseIcon,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EditIcon,
  Input,
  PlusIcon,
  RefreshIcon,
  TrashIcon,
  UsersIcon,
} from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { createElement, Fragment, type ReactNode, useEffect, useId, useMemo, useRef, useState } from 'react';

import { defaultHostId, splitHostId } from '../../lib/hostIdentity';
import { deleteSessionGroup, renameSessionGroup, setSessionGroups } from '../../lib/hubApi';
import { normalizeSessionGroupBulkOutcome } from '../../lib/sessionGroupBulk';
import { workspaceName } from '../../lib/sessionRailModel';
import { sessionsStore } from '../../stores/sessionsStore';
import { workspaceHostLabelsStore, workspacesStore } from '../../stores/workspacesStore';
import { refreshHostSessionSummaries } from './useSessionRail';

/** Mirrors the server's limits so the groups editor can say no before a round trip. */
export const MAX_GROUPS = MAX_SESSION_GROUPS;
export const MAX_GROUP_LENGTH = MAX_SESSION_GROUP_LENGTH;

export interface SessionGroupOption {
  name: string;
  /** Other sessions in the group; the edited session is left out, since its check says it. */
  members: readonly string[];
  /** Total persisted sessions carrying this group on the owning host. */
  totalMembers?: number;
}

export interface SessionGroupMember {
  id: string;
  name?: string;
  workspaceId?: string;
  groups?: readonly string[];
}

export interface SessionGroupBulkNotice {
  tone: 'status' | 'warning' | 'error';
  message: string;
  detail?: string;
  canRefresh?: boolean;
  canRetry?: boolean;
  refreshing?: boolean;
}

export interface SessionGroupRemoteConflict {
  added: readonly string[];
  removed: readonly string[];
  expanded: boolean;
}

function richText(template: string, nodes: Readonly<Record<string, ReactNode>>): ReactNode {
  const parts = template.split(/(\{\w+\})/u).map((part) => {
    const name = /^\{(\w+)\}$/u.exec(part)?.[1];
    return name !== undefined && Object.hasOwn(nodes, name) ? nodes[name] : part;
  });
  return createElement(Fragment, null, ...parts);
}

function normalizeGroupList(groups: readonly string[] | undefined): string[] {
  if (groups === undefined) return [];
  return [...new Set(groups.map(normalizeSessionGroupName).filter((name) => name !== ''))];
}

function sameGroupSet(left: readonly string[], right: readonly string[]): boolean {
  const a = normalizeGroupList(left);
  const b = normalizeGroupList(right);
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  return b.every((name) => setA.has(name));
}

function diffGroupSets(baseline: readonly string[], latest: readonly string[]): { added: string[]; removed: string[] } {
  const baseSet = new Set(normalizeGroupList(baseline));
  const latestSet = new Set(normalizeGroupList(latest));
  return {
    added: [...latestSet].filter((name) => !baseSet.has(name)),
    removed: [...baseSet].filter((name) => !latestSet.has(name)),
  };
}

/**
 * Resolves the owning host of a session. Returns `{ resolved: false }` when session and workspace
 * disagree on host or carry a malformed host prefix so bulk operations never fall back or broadcast.
 */
export function resolveSessionGroupHost(
  session: Pick<SessionGroupMember, 'id' | 'workspaceId'>,
  fallbackHost: string | undefined = defaultHostId(),
): { resolved: true; hostId: string | undefined } | { resolved: false } {
  const idHost = splitHostId(session.id)?.hostId;
  const workspaceHost = session.workspaceId === undefined ? undefined : splitHostId(session.workspaceId)?.hostId;
  if (idHost !== undefined && workspaceHost !== undefined && idHost !== workspaceHost) return { resolved: false };
  if (idHost === undefined && session.id.includes('/')) return { resolved: false };
  if (workspaceHost === undefined && session.workspaceId !== undefined && session.workspaceId.includes('/'))
    return { resolved: false };
  return { resolved: true, hostId: idHost ?? workspaceHost ?? fallbackHost };
}

/** Every group some session uses, in rail order, with NFC-normalized names and member lists. */
export function sessionGroupOptions(
  sessions: readonly SessionGroupMember[],
  editedId: string,
  extra: readonly string[] = [],
  untitledLabel = 'Untitled',
): SessionGroupOption[] {
  const normalizedSessions = sessions.map((session) => ({
    session,
    groups: normalizeGroupList(session.groups),
  }));
  const names = [...new Set([...normalizedSessions.flatMap(({ groups }) => groups), ...normalizeGroupList(extra)])];
  return names.map((name) => {
    const allInGroup = normalizedSessions.filter(({ groups }) => groups.includes(name));
    return {
      name,
      members: allInGroup
        .filter(({ session }) => session.id !== editedId)
        .map(({ session }) => session.name || untitledLabel),
      totalMembers: allInGroup.length,
    };
  });
}

/** The card's group row: one wrapping line of calm neutral chips under the status or branch line. */
export function SessionGroupChips({ groups }: { groups: readonly string[] }) {
  const t = useT();
  return (
    <span
      data-testid="session-groups"
      aria-label={t('webDashboard.sessionGroups.chips', 'Groups')}
      className="flex min-w-0 items-start gap-1.5 text-sm text-po-dim"
    >
      <UsersIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
      <span className="flex min-w-0 flex-wrap gap-1">
        {groups.map((group) => (
          <Badge key={group} tone="neutral" size="xs" className="font-normal">
            {group}
          </Badge>
        ))}
      </span>
    </span>
  );
}

export interface SessionGroupsViewProps {
  /** Which scope view is open: deferred Session membership edits or immediate Host management. */
  view?: 'session' | 'manage';
  sessionName?: string;
  hostLabel?: string;
  canManageHost?: boolean;
  options: readonly SessionGroupOption[];
  /** Persisted groups on the owning host for the Manage view (excludes unsaved draft-only names). */
  hostOptions?: readonly SessionGroupOption[];
  value: readonly string[];
  dirty?: boolean;
  query: string;
  /** The highlighted row in the Session membership list. */
  active?: string;
  /** A group being renamed in place in the Host manage view, and the name typed so far. */
  renaming?: { group: string; draft: string };
  /** A group waiting on its delete confirmation in the Host manage view. */
  deleting?: string;
  /** When set, shows an inline dirty-discard prompt before closing or switching to Manage. */
  confirmDiscard?: 'close' | 'manage';
  /** Present when another client updated this session's groups while the user has unsaved edits. */
  remoteConflict?: SessionGroupRemoteConflict;
  offline?: boolean;
  readOnly?: boolean;
  /** Structured feedback from a Host-level rename or delete operation. */
  bulkNotice?: SessionGroupBulkNotice;
  /** A failed save, validation error, or permission error. */
  error?: string;
  busy?: boolean;
  onQueryChange: (query: string) => void;
  onToggle: (group: string) => void;
  onCreate: () => void;
  onActive: (group: string | undefined) => void;
  onOpenManage?: () => void;
  onBackToSession?: () => void;
  onDone?: () => void;
  onKeepEditing?: () => void;
  onDiscardChanges?: () => void;
  onToggleConflictDiff?: () => void;
  onUseLatest?: () => void;
  onKeepDraft?: () => void;
  onRenameStart: (group: string) => void;
  onRenameDraft: (draft: string) => void;
  onRenameConfirm: () => void;
  onDeleteStart: (group: string) => void;
  onDeleteConfirm: () => void;
  /** Leaves a rename or delete confirmation without acting. */
  onRowCancel: () => void;
  onRefreshGroups?: () => void;
  onRetryBulk?: () => void;
  onCancel: () => void;
  onSave: () => void;
}

/**
 * The groups dialog body separating Session-level membership edits (deferred until Save changes)
 * from Host-level group management (immediate rename/delete across writable sessions on one host).
 */
export function SessionGroupsView({
  view = 'session',
  sessionName,
  hostLabel,
  canManageHost = true,
  options,
  hostOptions,
  value,
  dirty = true,
  query,
  active,
  renaming,
  deleting,
  confirmDiscard,
  remoteConflict,
  offline = false,
  readOnly = false,
  bulkNotice,
  error,
  busy = false,
  onQueryChange,
  onToggle,
  onCreate,
  onActive,
  onOpenManage,
  onBackToSession,
  onDone,
  onKeepEditing,
  onDiscardChanges,
  onToggleConflictDiff,
  onUseLatest,
  onKeepDraft,
  onRenameStart,
  onRenameDraft,
  onRenameConfirm,
  onDeleteStart,
  onDeleteConfirm,
  onRowCancel,
  onRefreshGroups,
  onRetryBulk,
  onCancel,
  onSave,
}: SessionGroupsViewProps) {
  const t = useT();
  const rowId = useId();
  const resolvedHostLabel = hostLabel || t('webDashboard.sessionGroups.thisComputer', 'This computer');
  const resolvedSessionName = sessionName || t('webDashboard.common.untitled', 'Untitled');
  const persistedOptions = hostOptions ?? options;

  const typed = normalizeSessionGroupName(query);
  const typedLower = typed.toLowerCase();
  const shown =
    typed === ''
      ? options
      : options.filter((group) => normalizeSessionGroupName(group.name).toLowerCase().includes(typedLower));
  const exactMatch =
    typed === '' ? undefined : options.find((group) => normalizeSessionGroupName(group.name) === typed);
  const canCreate = typed !== '' && exactMatch === undefined;
  const problem = !canCreate
    ? undefined
    : typed.length > MAX_SESSION_GROUP_LENGTH
      ? t('webDashboard.sessionGroups.nameTooLong', 'Group names are at most {max} characters ({count}/{max}).', {
          max: MAX_SESSION_GROUP_LENGTH,
          count: typed.length,
        })
      : value.length >= MAX_SESSION_GROUPS
        ? t('webDashboard.sessionGroups.tooMany', 'A session can belong to at most {max} groups.', {
            max: MAX_SESSION_GROUPS,
          })
        : undefined;

  if (view === 'manage') {
    const renameTo = renaming === undefined ? '' : normalizeSessionGroupName(renaming.draft);
    const renameTooLong = renameTo.length > MAX_SESSION_GROUP_LENGTH;
    const renameMerges =
      renaming !== undefined &&
      renameTo !== '' &&
      renameTo !== renaming.group &&
      persistedOptions.some((group) => group.name === renameTo);
    const renameDisabled = busy || offline || renameTo === '' || renameTooLong || renameTo === renaming?.group;

    return (
      <div className="flex flex-col gap-3" data-testid="session-groups-manage-view">
        {offline ? (
          <div
            role="status"
            data-testid="session-groups-offline"
            className="rounded-md border border-po-edge-yellow bg-po-tint-yellow px-3 py-2 text-sm text-po-yellow"
          >
            {t(
              'webDashboard.sessionGroups.manageOffline',
              '{host} is offline. Reconnect to rename or remove groups on this computer.',
              { host: resolvedHostLabel },
            )}
          </div>
        ) : null}

        {bulkNotice === undefined ? null : (
          <div
            role={bulkNotice.tone === 'error' ? 'alert' : 'status'}
            data-testid="session-groups-bulk-notice"
            className={`flex flex-col gap-2 rounded-md border px-3 py-2 text-sm ${
              bulkNotice.tone === 'error'
                ? 'border-po-edge-red bg-po-tint-red text-po-red'
                : bulkNotice.tone === 'warning'
                  ? 'border-po-edge-yellow bg-po-tint-yellow text-po-yellow'
                  : 'border-po-edge-green bg-po-tint-green text-po-green'
            }`}
          >
            <span className="break-words">{bulkNotice.message}</span>
            {bulkNotice.detail === undefined ? null : (
              <span className="break-words text-po-text">{bulkNotice.detail}</span>
            )}
            {bulkNotice.canRefresh || bulkNotice.canRetry ? (
              <div className="flex flex-wrap items-center gap-2 pt-0.5">
                {bulkNotice.canRefresh ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-testid="session-groups-refresh"
                    disabled={busy || bulkNotice.refreshing || offline}
                    onClick={onRefreshGroups}
                    className="gap-1.5 [@media(pointer:coarse)]:min-h-11"
                  >
                    <RefreshIcon aria-hidden className="size-3.5" />
                    {bulkNotice.refreshing
                      ? t('webDashboard.sessionGroups.refreshing', 'Refreshing...')
                      : t('webDashboard.sessionGroups.refreshGroups', 'Refresh groups')}
                  </Button>
                ) : null}
                {bulkNotice.canRetry ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid="session-groups-retry"
                    disabled={busy || bulkNotice.refreshing || offline}
                    onClick={onRetryBulk}
                    className="[@media(pointer:coarse)]:min-h-11"
                  >
                    {t('webDashboard.sessionGroups.retry', 'Retry')}
                  </Button>
                ) : null}
              </div>
            ) : null}
          </div>
        )}

        <div className="flex flex-col gap-1 rounded-md border border-po-border bg-po-panel p-1.5">
          {persistedOptions.length === 0 ? (
            <p className="px-2 py-3 text-sm text-po-dim" data-testid="session-groups-manage-empty">
              {t(
                'webDashboard.sessionGroups.manageEmpty',
                'No groups on {host} yet. Create one in session membership first.',
                { host: resolvedHostLabel },
              )}
            </p>
          ) : (
            persistedOptions.map((group) => {
              const total = group.totalMembers ?? group.members.length + (value.includes(group.name) ? 1 : 0);
              const countLabel =
                total === 1
                  ? t('webDashboard.sessionGroups.sessionCountOne', '1 session')
                  : t('webDashboard.sessionGroups.sessionCountMany', '{count} sessions', { count: total });

              if (renaming?.group === group.name) {
                return (
                  <div
                    key={group.name}
                    data-testid={`session-group-rename-${group.name}`}
                    className="flex flex-col gap-2 rounded-sm bg-po-deep p-2"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <Input
                        aria-label={t('webDashboard.sessionGroups.renameGroup', 'Rename {name}', {
                          name: group.name,
                        })}
                        value={renaming.draft}
                        autoFocus
                        disabled={busy || offline}
                        onChange={(event) => onRenameDraft(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key !== 'Enter') return;
                          event.preventDefault();
                          if (!renameDisabled) onRenameConfirm();
                        }}
                        className="h-8 min-w-36 flex-1"
                      />
                      <div className="flex items-center gap-1.5">
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={busy}
                          onClick={onRowCancel}
                          className="[@media(pointer:coarse)]:min-h-11"
                        >
                          {t('webDashboard.sessionGroups.cancel', 'Cancel')}
                        </Button>
                        <Button
                          type="button"
                          variant={renameMerges ? 'danger' : 'primary'}
                          size="sm"
                          disabled={renameDisabled}
                          onClick={onRenameConfirm}
                          className="[@media(pointer:coarse)]:min-h-11"
                        >
                          {renameMerges
                            ? t('webDashboard.sessionGroups.mergeConfirm', 'Merge groups')
                            : t('webDashboard.sessionGroups.rename', 'Rename')}
                        </Button>
                      </div>
                    </div>
                    {renameTooLong ? (
                      <span role="alert" className="text-sm text-po-red">
                        {t(
                          'webDashboard.sessionGroups.nameTooLong',
                          'Group names are at most {max} characters ({count}/{max}).',
                          { max: MAX_SESSION_GROUP_LENGTH, count: renameTo.length },
                        )}
                      </span>
                    ) : renameMerges ? (
                      <span
                        role="status"
                        data-testid="session-groups-merge-warning"
                        className="rounded-sm border border-po-edge-yellow bg-po-tint-yellow px-2 py-1.5 text-sm text-po-yellow"
                      >
                        {t(
                          'webDashboard.sessionGroups.renameMergeWarning',
                          '“{to}” already exists on {host}. Renaming merges both groups and allows their sessions to message each other.',
                          { to: renameTo, host: resolvedHostLabel },
                        )}
                      </span>
                    ) : (
                      <span className="text-sm text-po-dim">
                        {t(
                          'webDashboard.sessionGroups.renameHostHint',
                          'Rename “{from}” to “{to}” on {host}? This updates writable sessions across workspaces on this computer immediately.',
                          {
                            from: group.name,
                            to: renameTo || group.name,
                            host: resolvedHostLabel,
                          },
                        )}
                      </span>
                    )}
                  </div>
                );
              }

              if (deleting === group.name) {
                return (
                  <div
                    key={group.name}
                    data-testid={`session-group-delete-${group.name}`}
                    className="flex flex-col gap-2 rounded-sm border border-po-edge-red bg-po-tint-red p-2"
                  >
                    <span className="break-words text-sm text-po-text">
                      {richText(
                        t(
                          'webDashboard.sessionGroups.deleteHostConfirm',
                          'Remove {name} from {host}? This removes it from writable sessions across workspaces on this computer immediately.',
                        ),
                        {
                          name: <span className="font-semibold text-po-hi">{group.name}</span>,
                          host: <span className="font-semibold text-po-hi">{resolvedHostLabel}</span>,
                        },
                      )}
                    </span>
                    <div className="flex items-center justify-end gap-1.5">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={busy}
                        onClick={onRowCancel}
                        className="[@media(pointer:coarse)]:min-h-11"
                      >
                        {t('webDashboard.sessionGroups.cancel', 'Cancel')}
                      </Button>
                      <Button
                        type="button"
                        variant="danger"
                        size="sm"
                        disabled={busy || offline}
                        onClick={onDeleteConfirm}
                        className="[@media(pointer:coarse)]:min-h-11"
                      >
                        {t('webDashboard.sessionGroups.delete', 'Delete')}
                      </Button>
                    </div>
                  </div>
                );
              }

              return (
                <div
                  key={group.name}
                  data-testid={`session-group-manage-${group.name}`}
                  className="flex items-center justify-between gap-2 rounded-sm px-2 py-1.5 hover:bg-po-deep"
                >
                  <div className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate text-base font-medium text-po-hi">{group.name}</span>
                    <span className="text-sm text-po-dim">{countLabel}</span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={busy || offline}
                      aria-label={t('webDashboard.sessionGroups.renameGroup', 'Rename {name}', { name: group.name })}
                      onClick={() => onRenameStart(group.name)}
                      className="gap-1 [@media(pointer:coarse)]:min-h-11"
                    >
                      <EditIcon aria-hidden className="size-3.5" />
                      {t('webDashboard.sessionGroups.rename', 'Rename')}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={busy || offline}
                      aria-label={t('webDashboard.sessionGroups.deleteGroup', 'Delete {name}', { name: group.name })}
                      onClick={() => onDeleteStart(group.name)}
                      className="gap-1 text-po-red hover:text-po-red [@media(pointer:coarse)]:min-h-11"
                    >
                      <TrashIcon aria-hidden className="size-3.5" />
                      {t('webDashboard.sessionGroups.delete', 'Delete')}
                    </Button>
                  </div>
                </div>
              );
            })
          )}
        </div>

        {error === undefined ? null : (
          <span role="alert" data-testid="session-groups-error" className="break-words text-sm text-po-red">
            {error}
          </span>
        )}

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            size="md"
            disabled={busy}
            data-testid="session-groups-back"
            onClick={onBackToSession}
          >
            {t('webDashboard.sessionGroups.backToSession', 'Back to {session}', { session: resolvedSessionName })}
          </Button>
          <Button
            type="button"
            variant="primary"
            size="md"
            disabled={busy}
            data-testid="session-groups-done"
            onClick={onDone ?? onCancel}
          >
            {t('webDashboard.sessionGroups.done', 'Done')}
          </Button>
        </DialogFooter>
      </div>
    );
  }

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (!dirty || busy || offline || readOnly || remoteConflict !== undefined) return;
        onSave();
      }}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <DialogDescription className="min-w-0 flex-1">
          {t('webDashboard.sessionGroups.description', 'Sessions that share a group can message each other.')}
        </DialogDescription>
        {onOpenManage === undefined ? null : (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="session-groups-manage"
            disabled={!canManageHost || busy || offline || readOnly}
            onClick={onOpenManage}
            className="shrink-0 text-po-dim hover:text-po-hi [@media(pointer:coarse)]:min-h-11"
          >
            {t('webDashboard.sessionGroups.manageLink', 'Manage groups on {host}', { host: resolvedHostLabel })}
          </Button>
        )}
      </div>

      {readOnly ? (
        <div
          role="alert"
          data-testid="session-groups-readonly"
          className="rounded-md border border-po-edge-red bg-po-tint-red px-3 py-2 text-sm text-po-red"
        >
          {t('webDashboard.sessionGroups.revoked', 'You can no longer edit groups for this session.')}
        </div>
      ) : offline ? (
        <div
          role="status"
          data-testid="session-groups-offline"
          className="rounded-md border border-po-edge-yellow bg-po-tint-yellow px-3 py-2 text-sm text-po-yellow"
        >
          {t(
            'webDashboard.sessionGroups.offlineDraft',
            '{host} is offline. Reconnect to save your draft, or discard changes.',
            { host: resolvedHostLabel },
          )}
        </div>
      ) : null}

      {!readOnly && remoteConflict !== undefined ? (
        <div
          role="status"
          data-testid="session-groups-conflict"
          className="flex flex-col gap-2 rounded-md border border-po-edge-yellow bg-po-tint-yellow px-3 py-2 text-sm"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-po-yellow">
              {t('webDashboard.sessionGroups.conflictTitle', 'Groups changed elsewhere while you were editing.')}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="session-groups-review-latest"
              onClick={onToggleConflictDiff}
              className="[@media(pointer:coarse)]:min-h-11"
            >
              {t('webDashboard.sessionGroups.reviewLatest', 'Review latest groups')}
            </Button>
          </div>
          {remoteConflict.expanded ? (
            <div data-testid="session-groups-conflict-diff" className="flex flex-col gap-1 text-po-text">
              {remoteConflict.added.length > 0 ? (
                <span>
                  {t('webDashboard.sessionGroups.conflictAdded', 'Added elsewhere: {groups}', {
                    groups: remoteConflict.added.join(', '),
                  })}
                </span>
              ) : null}
              {remoteConflict.removed.length > 0 ? (
                <span>
                  {t('webDashboard.sessionGroups.conflictRemoved', 'Removed elsewhere: {groups}', {
                    groups: remoteConflict.removed.join(', '),
                  })}
                </span>
              ) : null}
            </div>
          ) : null}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="session-groups-use-latest"
              disabled={busy}
              onClick={onUseLatest}
              className="[@media(pointer:coarse)]:min-h-11"
            >
              {t('webDashboard.sessionGroups.useLatest', 'Use latest')}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="session-groups-keep-draft"
              disabled={busy}
              onClick={onKeepDraft}
              className="[@media(pointer:coarse)]:min-h-11"
            >
              {t('webDashboard.sessionGroups.keepDraft', 'Keep my draft')}
            </Button>
          </div>
        </div>
      ) : null}

      {confirmDiscard === undefined ? null : (
        <div
          role="alert"
          data-testid="session-groups-discard-guard"
          className="flex flex-col gap-2 rounded-md border border-po-edge-yellow bg-po-tint-yellow px-3 py-2 text-sm"
        >
          <span className="text-po-hi">
            {confirmDiscard === 'manage'
              ? t(
                  'webDashboard.sessionGroups.discardToManage',
                  'Discard unsaved membership changes before managing groups on {host}?',
                  { host: resolvedHostLabel },
                )
              : t('webDashboard.sessionGroups.discardToClose', 'Discard unsaved group changes for {session}?', {
                  session: resolvedSessionName,
                })}
          </span>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="session-groups-keep-editing"
              onClick={onKeepEditing}
              className="[@media(pointer:coarse)]:min-h-11"
            >
              {t('webDashboard.sessionGroups.keepEditing', 'Keep editing')}
            </Button>
            <Button
              type="button"
              variant="danger"
              size="sm"
              data-testid="session-groups-discard-changes"
              onClick={onDiscardChanges}
              className="[@media(pointer:coarse)]:min-h-11"
            >
              {t('webDashboard.sessionGroups.discardChanges', 'Discard changes')}
            </Button>
          </div>
        </div>
      )}

      {value.length > 0 ? (
        <div
          data-testid="session-groups-selected"
          className="flex flex-wrap items-center gap-1.5 rounded-md border border-po-border-soft bg-po-deep px-2.5 py-2"
        >
          {value.map((name) => (
            <Badge key={name} tone="neutral" size="xs" className="max-w-full gap-1 font-normal">
              <span className="truncate">{name}</span>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                disabled={busy || readOnly}
                aria-label={t('webDashboard.sessionGroups.removeChip', 'Remove {name}', { name })}
                className="chip-x h-5 w-5 shrink-0 p-0 text-po-dim hover:bg-transparent hover:text-po-hi [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11"
                onClick={() => onToggle(name)}
              >
                <CloseIcon aria-hidden className="size-3" />
              </Button>
            </Badge>
          ))}
        </div>
      ) : null}

      <div className="flex flex-col overflow-hidden rounded-md border border-po-border focus-within:border-po-edge-green">
        <div className="flex items-center bg-po-deep px-2.5 py-1.5">
          <Input
            variant="bare"
            data-testid="session-groups-query"
            aria-label={t('webDashboard.sessionGroups.query', 'Find or create a group')}
            autoFocus
            disabled={busy || readOnly}
            placeholder={
              value.length === 0
                ? t('webDashboard.sessionGroups.query', 'Find or create a group')
                : t('webDashboard.sessionGroups.addAnother', 'Filter or create another group')
            }
            value={query}
            onChange={(event) => {
              onQueryChange(event.target.value);
              onActive(undefined);
            }}
            onKeyDown={(event) => {
              if (event.key === 'ArrowDown' && shown.length > 0) {
                event.preventDefault();
                const currentIndex = active === undefined ? -1 : shown.findIndex((item) => item.name === active);
                const next = shown[(currentIndex + 1) % shown.length];
                if (next !== undefined) onActive(next.name);
                return;
              }
              if (event.key === 'ArrowUp' && shown.length > 0) {
                event.preventDefault();
                const currentIndex = active === undefined ? 0 : shown.findIndex((item) => item.name === active);
                const next = shown[(currentIndex - 1 + shown.length) % shown.length];
                if (next !== undefined) onActive(next.name);
                return;
              }
              if (event.key !== 'Enter') return;
              event.preventDefault();
              if (readOnly || busy) return;
              if (typed === '') return;
              const activeRow = active === undefined ? undefined : shown.find((item) => item.name === active);
              if (activeRow !== undefined) {
                onToggle(activeRow.name);
                onQueryChange('');
                onActive(undefined);
              } else if (canCreate) {
                if (problem === undefined) onCreate();
              } else if (exactMatch !== undefined) {
                onToggle(exactMatch.name);
                onQueryChange('');
              }
            }}
            className="h-7 min-w-24 flex-1"
          />
        </div>
        <div
          className="flex max-h-60 flex-col overflow-y-auto border-t border-po-border-soft p-1"
          onMouseLeave={() => onActive(undefined)}
        >
          {shown.map((group, index) => {
            const on = value.includes(group.name);
            const checkboxId = `${rowId}-${String(index)}`;
            return (
              <div
                key={group.name}
                data-testid={`session-group-${group.name}`}
                onMouseEnter={() => onActive(group.name)}
                className={`flex items-start gap-2.5 rounded-sm px-2 py-1.5 ${
                  on ? 'bg-po-tint-green' : active === group.name ? 'bg-po-deep' : ''
                }`}
              >
                <label
                  htmlFor={checkboxId}
                  className={`flex min-w-0 flex-1 items-start gap-2.5 ${readOnly ? 'cursor-default' : 'cursor-pointer'}`}
                >
                  <Checkbox
                    id={checkboxId}
                    checked={on}
                    disabled={busy || readOnly}
                    onCheckedChange={() => onToggle(group.name)}
                    className="mt-1"
                  />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className={`break-words text-base ${on ? 'font-semibold text-po-hi' : 'text-po-text'}`}>
                      {group.name}
                    </span>
                    <span className="truncate text-sm text-po-dim" title={group.members.join(', ')}>
                      {group.members.length === 0
                        ? t('webDashboard.sessionGroups.noMembers', 'No other sessions yet')
                        : group.members.join(', ')}
                    </span>
                  </span>
                </label>
              </div>
            );
          })}
          {shown.length === 0 && !canCreate ? (
            <p className="px-2 py-3 text-sm text-po-dim" data-testid="session-groups-empty">
              {t(
                'webDashboard.sessionGroups.emptyCatalog',
                'No groups on {host} yet. Type a name above to create one.',
                { host: resolvedHostLabel },
              )}
            </p>
          ) : null}
          {canCreate ? (
            <Button
              type="button"
              variant="ghost"
              size="card"
              data-testid="session-groups-create"
              disabled={problem !== undefined || busy || readOnly}
              onClick={onCreate}
              className={`flex h-auto w-full flex-col items-start gap-0.5 rounded-sm px-2 py-2 text-left whitespace-normal ${
                problem === undefined ? 'bg-po-deep' : ''
              }`}
            >
              <span
                className={`flex min-w-0 items-start gap-2.5 text-base ${
                  problem === undefined ? 'text-po-hi' : 'text-po-faint'
                }`}
              >
                <PlusIcon aria-hidden className="mt-1 size-3.5 shrink-0" />
                <span className="break-words">
                  {t('webDashboard.sessionGroups.create', 'Create group “{name}”', { name: typed })}
                </span>
              </span>
              {problem === undefined ? null : (
                <span role="alert" className="pl-6 break-words text-sm text-po-red">
                  {problem}
                </span>
              )}
            </Button>
          ) : null}
        </div>
      </div>

      <span className="text-sm text-po-dim">
        {t('webDashboard.sessionGroups.count', '{count} of {max} groups', {
          count: value.length,
          max: MAX_SESSION_GROUPS,
        })}
      </span>

      {error === undefined ? null : (
        <span role="alert" data-testid="session-groups-error" className="break-words text-sm text-po-red">
          {error}
        </span>
      )}

      <DialogFooter>
        {readOnly ? (
          <Button type="button" variant="primary" size="md" onClick={onCancel}>
            {t('webDashboard.sessionGroups.close', 'Close')}
          </Button>
        ) : (
          <>
            <Button type="button" variant="outline" size="md" disabled={busy} onClick={onCancel}>
              {t('webDashboard.sessionGroups.cancel', 'Cancel')}
            </Button>
            <Button
              type="submit"
              variant="primary"
              size="md"
              disabled={!dirty || busy || offline || readOnly || remoteConflict !== undefined}
            >
              {t('webDashboard.sessionGroups.saveChanges', 'Save changes')}
            </Button>
          </>
        )}
      </DialogFooter>
    </form>
  );
}

type PendingBulkAction =
  | { kind: 'rename'; from: string; to: string; hostId: string | undefined }
  | { kind: 'delete'; name: string; hostId: string | undefined };

/** Shared groups dialog mounted beside the rail templates, scoped to the session's owning host. */
export function SessionGroupsDialog({ sessionId, onClose }: { sessionId: string; onClose: () => void }) {
  const t = useT();
  const order = useStore(sessionsStore, (state) => state.order);
  const byId = useStore(sessionsStore, (state) => state.byId);
  const workspacesById = useStore(workspacesStore, (state) => state.byId);
  const hostLabels = useStore(workspaceHostLabelsStore, (state) => state);
  const entry = byId[sessionId];
  const initialCanInteract = useRef(entry?.canInteract === true);
  const epochRef = useRef(0);
  const busyRef = useRef(false);

  const initialGroups = useMemo(() => normalizeGroupList(entry?.summary.groups), []);
  const [view, setView] = useState<'session' | 'manage'>('session');
  const [baseline, setBaseline] = useState<string[]>(initialGroups);
  const [draft, setDraft] = useState<string[]>(initialGroups);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState<string>();
  const [renaming, setRenaming] = useState<{ group: string; draft: string }>();
  const [deleting, setDeleting] = useState<string>();
  const [confirmDiscard, setConfirmDiscard] = useState<'close' | 'manage'>();
  const [conflictExpanded, setConflictExpanded] = useState(false);
  const [bulkNotice, setBulkNotice] = useState<SessionGroupBulkNotice>();
  const [lastBulkAction, setLastBulkAction] = useState<PendingBulkAction>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [readOnly, setReadOnly] = useState(false);

  useEffect(() => {
    epochRef.current += 1;
    busyRef.current = false;
    return () => {
      epochRef.current += 1;
      busyRef.current = false;
    };
  }, [sessionId]);

  const latest = useMemo(() => normalizeGroupList(entry?.summary.groups), [entry?.summary.groups]);
  const dirty = !sameGroupSet(draft, baseline);
  const offline = entry !== undefined && entry.attach === 'offline';
  const revokedNow = !entry || entry.canInteract !== true;

  // Distinguish permission revocation / deletion from host disconnect.
  useEffect(() => {
    if (!initialCanInteract.current) {
      onClose();
      return;
    }
    if (revokedNow) {
      if (!dirty && bulkNotice === undefined) {
        onClose();
      } else {
        setReadOnly(true);
        setConfirmDiscard(undefined);
        setRenaming(undefined);
        setDeleting(undefined);
      }
    } else if (readOnly) {
      setReadOnly(false);
    }
  }, [revokedNow, dirty, bulkNotice, readOnly, onClose]);

  // Live remote updates: sync silently when clean; surface Review latest groups when dirty.
  const remoteChanged = !revokedNow && !sameGroupSet(latest, baseline);
  useEffect(() => {
    if (!remoteChanged) {
      setConflictExpanded(false);
      return;
    }
    if (!dirty) {
      setBaseline(latest);
      setDraft(latest);
    }
  }, [remoteChanged, dirty, latest]);

  const remoteConflict: SessionGroupRemoteConflict | undefined =
    dirty && remoteChanged
      ? {
          ...diffGroupSets(baseline, latest),
          expanded: conflictExpanded,
        }
      : undefined;

  const owner = useMemo(() => (entry ? resolveSessionGroupHost(entry.summary) : { resolved: false as const }), [entry]);

  const hostLabel = useMemo(() => {
    if (owner.resolved && owner.hostId !== undefined) {
      return hostLabels[owner.hostId] ?? owner.hostId;
    }
    return t('webDashboard.sessionGroups.thisComputer', 'This computer');
  }, [owner, hostLabels, t]);

  const sessionName = entry?.summary.name || t('webDashboard.common.untitled', 'Untitled');
  const workspaceLabel = useMemo(() => {
    if (!entry) return undefined;
    const workspace = entry.summary.workspaceId ? workspacesById[entry.summary.workspaceId] : undefined;
    if (workspace === undefined || workspace.kind === 'session') return undefined;
    return workspaceName(workspace);
  }, [entry, workspacesById]);
  const scopeLabel = workspaceLabel ? `${workspaceLabel} · ${hostLabel}` : hostLabel;

  const hostSessions = useMemo(() => {
    if (!entry) return [];
    if (!owner.resolved) return [entry.summary];
    const result: SessionGroupMember[] = [];
    for (const id of order) {
      const candidate = byId[id]?.summary;
      if (!candidate) continue;
      const candidateHost = resolveSessionGroupHost(candidate);
      if (candidateHost.resolved && candidateHost.hostId === owner.hostId) result.push(candidate);
    }
    return result;
  }, [order, byId, entry, owner]);

  const untitled = t('webDashboard.common.untitled', 'Untitled');
  const options = useMemo(
    () => sessionGroupOptions(hostSessions, sessionId, draft, untitled),
    [hostSessions, sessionId, draft, untitled],
  );
  const persistedHostOptions = useMemo(
    () => sessionGroupOptions(hostSessions, sessionId, [], untitled),
    [hostSessions, sessionId, untitled],
  );

  if (!initialCanInteract.current || (!entry && !readOnly)) return null;

  const ensureInteract = (): boolean => {
    const current = sessionsStore.state.byId[sessionId];
    if (!current || current.canInteract !== true) {
      setReadOnly(true);
      setError(t('webDashboard.sessionGroups.noPermission', 'You cannot change groups for this session.'));
      return false;
    }
    return true;
  };

  const resolveBulkHost = (): { resolved: true; hostId: string | undefined } | { resolved: false } => {
    const current = sessionsStore.state.byId[sessionId];
    if (!current) return { resolved: false };
    return resolveSessionGroupHost(current.summary);
  };

  const rowCancel = (): void => {
    setRenaming(undefined);
    setDeleting(undefined);
  };

  const requestClose = (): void => {
    if (busyRef.current) return;
    if (view === 'session' && dirty && !readOnly) {
      setConfirmDiscard('close');
      return;
    }
    onClose();
  };

  const requestManage = (): void => {
    if (busyRef.current || !owner.resolved || offline || readOnly) return;
    if (dirty) {
      setConfirmDiscard('manage');
      return;
    }
    setError(undefined);
    setBulkNotice(undefined);
    setView('manage');
  };

  const refreshHostGroups = async (hostId: string | undefined): Promise<{ ok: true } | { error: string }> => {
    const reqEpoch = epochRef.current;
    setBulkNotice((current) => (current === undefined ? current : { ...current, refreshing: true }));
    const result = await refreshHostSessionSummaries(hostId);
    if (epochRef.current !== reqEpoch) return result;
    if ('ok' in result) {
      setBulkNotice({
        tone: 'status',
        message: t('webDashboard.sessionGroups.refreshed', 'Group list refreshed from {host}.', { host: hostLabel }),
      });
    } else {
      setBulkNotice((current) => ({
        tone: 'error',
        message:
          current?.message ??
          t(
            'webDashboard.sessionGroups.refreshFailed',
            'Could not refresh groups from {host}; check connection before retrying.',
            {
              host: hostLabel,
            },
          ),
        detail: t(
          'webDashboard.sessionGroups.refreshFailed',
          'Could not refresh groups from {host}; check connection before retrying.',
          { host: hostLabel },
        ),
        canRefresh: true,
        canRetry: current?.canRetry,
        refreshing: false,
      }));
    }
    return result;
  };

  const executeBulkAction = async (action: PendingBulkAction): Promise<void> => {
    if (busyRef.current || !ensureInteract()) return;
    const reqEpoch = epochRef.current;
    busyRef.current = true;
    setBusy(true);
    setError(undefined);
    setBulkNotice(undefined);
    setLastBulkAction(action);
    const groupLabel = action.kind === 'rename' ? action.from : action.name;

    try {
      const raw: SessionGroupBulkResult | { error: string } =
        action.kind === 'rename'
          ? await renameSessionGroup(action.from, action.to, action.hostId)
          : await deleteSessionGroup(action.name, action.hostId);
      if (epochRef.current !== reqEpoch) return;
      const result = normalizeSessionGroupBulkOutcome(raw);

      if ('ok' in result) {
        rowCancel();
        if (result.sessions === 0) {
          setBulkNotice({
            tone: 'warning',
            message: t(
              'webDashboard.sessionGroups.noneWritable',
              'No writable sessions in “{name}” on {host} changed. Read-only members stay unchanged.',
              { name: groupLabel, host: hostLabel },
            ),
          });
          return;
        }
        if (action.kind === 'rename') {
          const updateList = (list: readonly string[]) =>
            normalizeGroupList(list.map((name) => (name === action.from ? action.to : name)));
          setBaseline((current) => updateList(current));
          setDraft((current) => updateList(current));
        } else {
          const filterList = (list: readonly string[]) => list.filter((name) => name !== action.name);
          setBaseline((current) => filterList(current));
          setDraft((current) => filterList(current));
        }
        setBulkNotice({
          tone: 'status',
          message:
            result.sessions === 1
              ? t('webDashboard.sessionGroups.bulkUpdatedOne', 'Updated 1 session on {host}.', { host: hostLabel })
              : t('webDashboard.sessionGroups.bulkUpdatedMany', 'Updated {count} sessions on {host}.', {
                  count: result.sessions,
                  host: hostLabel,
                }),
        });
        return;
      }

      if (result.kind === 'partial') {
        rowCancel();
        const updated = result.sessions ?? 0;
        const failedCount = result.failed?.length ?? 0;
        const summary = t(
          'webDashboard.sessionGroups.bulkPartial',
          'Updated {updated} sessions on {host}; {failedCount} failed.',
          { updated, host: hostLabel, failedCount },
        );
        setBulkNotice({
          tone: 'warning',
          message: summary,
          refreshing: true,
        });
        const refreshed = await refreshHostSessionSummaries(action.hostId);
        if (epochRef.current !== reqEpoch) return;
        if ('ok' in refreshed) {
          setBulkNotice({
            tone: 'warning',
            message: summary,
            detail: t(
              'webDashboard.sessionGroups.partialRefreshed',
              'Group list refreshed from {host}. Review remaining members before retrying.',
              { host: hostLabel },
            ),
          });
        } else {
          setBulkNotice({
            tone: 'error',
            message: summary,
            detail: t(
              'webDashboard.sessionGroups.refreshFailed',
              'Could not refresh groups from {host}; check connection before retrying.',
              { host: hostLabel },
            ),
            canRefresh: true,
          });
        }
        return;
      }

      if (result.kind === 'unreachable') {
        setBulkNotice({
          tone: 'error',
          message: t(
            'webDashboard.sessionGroups.bulkUnreachable',
            'Could not reach {host}. Refresh groups to check whether the change applied before retrying.',
            { host: hostLabel },
          ),
          canRefresh: true,
        });
        return;
      }

      if (result.kind === 'validation' || result.kind === 'forbidden') {
        setError(result.error);
        return;
      }

      // Generic HTTP / unknown-outcome failure ('failed'): never invent counts; prioritize Refresh before Retry.
      setBulkNotice({
        tone: 'error',
        message: t(
          'webDashboard.sessionGroups.bulkFailedUnknown',
          'Could not confirm whether {host} finished updating “{name}”. {error} Refresh groups from {host} before retrying.',
          { host: hostLabel, name: groupLabel, error: result.error },
        ),
        canRefresh: true,
        canRetry: true,
      });
    } catch {
      if (epochRef.current !== reqEpoch) return;
      setBulkNotice({
        tone: 'error',
        message: t(
          'webDashboard.sessionGroups.bulkUnreachable',
          'Could not reach {host}. Refresh groups to check whether the change applied before retrying.',
          { host: hostLabel },
        ),
        canRefresh: true,
      });
    } finally {
      if (epochRef.current === reqEpoch) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  };

  const handleSave = async (): Promise<void> => {
    if (busyRef.current || !dirty || offline || readOnly || remoteConflict !== undefined) return;
    if (!ensureInteract()) return;
    const reqEpoch = epochRef.current;
    busyRef.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const result = await setSessionGroups(sessionId, draft);
      if (epochRef.current !== reqEpoch) return;
      if ('ok' in result) {
        onClose();
      } else {
        setError(result.error);
      }
    } catch {
      if (epochRef.current !== reqEpoch) return;
      setError(t('webDashboard.sessionGroups.unreachable', 'The cockpit hub is unreachable.'));
    } finally {
      if (epochRef.current === reqEpoch) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  };

  return (
    <Dialog open onOpenChange={(next) => !next && requestClose()}>
      <DialogContent width="sm" data-testid={`session-groups-dialog-${sessionId}`} aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>
            {view === 'manage'
              ? t('webDashboard.sessionGroups.manageTitle', 'Manage groups on {host}', { host: hostLabel })
              : t('webDashboard.sessionGroups.titleFor', 'Groups for {session}', { session: sessionName })}
          </DialogTitle>
          <p className="text-sm text-po-dim" data-testid="session-groups-scope">
            {view === 'manage'
              ? t(
                  'webDashboard.sessionGroups.manageSubtitle',
                  'Changes apply immediately to writable sessions across workspaces on {host}.',
                  { host: hostLabel },
                )
              : scopeLabel}
          </p>
        </DialogHeader>
        <DialogBody>
          <SessionGroupsView
            view={view}
            sessionName={sessionName}
            hostLabel={hostLabel}
            canManageHost={owner.resolved}
            options={options}
            hostOptions={persistedHostOptions}
            value={draft}
            dirty={dirty}
            query={query}
            active={active}
            renaming={renaming}
            deleting={deleting}
            confirmDiscard={confirmDiscard}
            remoteConflict={remoteConflict}
            offline={offline}
            readOnly={readOnly}
            bulkNotice={bulkNotice}
            error={error}
            busy={busy}
            onQueryChange={setQuery}
            onToggle={(group) => {
              if (readOnly || busy) return;
              setError(undefined);
              const normalized = normalizeSessionGroupName(group);
              if (draft.includes(normalized)) setDraft(draft.filter((name) => name !== normalized));
              else if (draft.length >= MAX_SESSION_GROUPS)
                setError(
                  t('webDashboard.sessionGroups.tooMany', 'A session can belong to at most {max} groups.', {
                    max: MAX_SESSION_GROUPS,
                  }),
                );
              else setDraft([...draft, normalized]);
            }}
            onCreate={() => {
              if (readOnly || busy) return;
              const name = normalizeSessionGroupName(query);
              if (name === '' || name.length > MAX_SESSION_GROUP_LENGTH || draft.length >= MAX_SESSION_GROUPS) return;
              if (!draft.includes(name)) setDraft([...draft, name]);
              setQuery('');
              setActive(undefined);
            }}
            onActive={setActive}
            onOpenManage={requestManage}
            onBackToSession={() => {
              if (busyRef.current) return;
              rowCancel();
              setError(undefined);
              setBulkNotice(undefined);
              setView('session');
            }}
            onDone={() => {
              if (busyRef.current) return;
              onClose();
            }}
            onKeepEditing={() => setConfirmDiscard(undefined)}
            onDiscardChanges={() => {
              const target = confirmDiscard;
              setConfirmDiscard(undefined);
              setDraft(latest);
              setBaseline(latest);
              setError(undefined);
              if (target === 'manage') {
                setBulkNotice(undefined);
                setView('manage');
              } else {
                onClose();
              }
            }}
            onToggleConflictDiff={() => setConflictExpanded((current) => !current)}
            onUseLatest={() => {
              setBaseline(latest);
              setDraft(latest);
              setConflictExpanded(false);
              setError(undefined);
            }}
            onKeepDraft={() => {
              setBaseline(latest);
              setConflictExpanded(false);
              setError(undefined);
            }}
            onRenameStart={(group) => {
              setDeleting(undefined);
              setError(undefined);
              setRenaming({ group, draft: group });
            }}
            onRenameDraft={(nextDraft) =>
              setRenaming((current) => (current === undefined ? current : { ...current, draft: nextDraft }))
            }
            onRenameConfirm={() => {
              if (renaming === undefined || !ensureInteract()) return;
              const to = normalizeSessionGroupName(renaming.draft);
              if (to === '' || to === renaming.group) {
                rowCancel();
                return;
              }
              if (to.length > MAX_SESSION_GROUP_LENGTH) {
                setError(
                  t(
                    'webDashboard.sessionGroups.nameTooLong',
                    'Group names are at most {max} characters ({count}/{max}).',
                    { max: MAX_SESSION_GROUP_LENGTH, count: to.length },
                  ),
                );
                return;
              }
              const host = resolveBulkHost();
              if (!host.resolved) {
                setError(
                  t('webDashboard.sessionGroups.unknownHost', 'Could not determine which host owns this session.'),
                );
                return;
              }
              void executeBulkAction({ kind: 'rename', from: renaming.group, to, hostId: host.hostId });
            }}
            onDeleteStart={(group) => {
              setRenaming(undefined);
              setError(undefined);
              setDeleting(group);
            }}
            onDeleteConfirm={() => {
              if (deleting === undefined || !ensureInteract()) return;
              const host = resolveBulkHost();
              if (!host.resolved) {
                setError(
                  t('webDashboard.sessionGroups.unknownHost', 'Could not determine which host owns this session.'),
                );
                return;
              }
              void executeBulkAction({ kind: 'delete', name: deleting, hostId: host.hostId });
            }}
            onRowCancel={rowCancel}
            onRefreshGroups={() => {
              if (busyRef.current) return;
              const host = resolveBulkHost();
              const hostId = lastBulkAction?.hostId ?? (host.resolved ? host.hostId : undefined);
              void refreshHostGroups(hostId);
            }}
            onRetryBulk={() => {
              if (lastBulkAction !== undefined) void executeBulkAction(lastBulkAction);
            }}
            onCancel={requestClose}
            onSave={() => {
              void handleSave();
            }}
          />
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}
