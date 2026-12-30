import {
  MAX_SESSION_GROUP_LENGTH,
  MAX_SESSION_GROUPS,
  normalizeSessionGroupName,
  useT,
} from '@agimon-ai/po-core/native';
import type {
  NativeTemplateSessionsActions,
  NativeTemplateSessionsProps,
  SessionGroupBulkResult,
  WebTemplateRailDirectoryListing,
  WebTemplateRailPendingSetup,
  WebTemplateRailSession,
  WebTemplateRailWorkspace,
} from '@agimon-ai/po-core/native';
import {
  Badge,
  Button,
  CheckIcon,
  CloseIcon,
  FolderIcon,
  fontOf,
  Input,
  Label,
  ListRow,
  PlusIcon,
  Sheet,
  SheetBody,
  SheetContent,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  Spinner,
  Textarea,
} from '@agimon-ai/po-native-components';
import { useSurfaceActivity } from '@agimon-ai/po-native-components/surfaceActivity';
import { normalizeSessionGroupBulkOutcome } from '@agimon-ai/po-web-dashboard/core';
import type { ReactNode } from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Keyboard, Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { MoveSessionSheet } from './MoveSessionSheet';
import { richText } from './richText';
import {
  createProblem,
  filterHostPeerSessions,
  normalizeGroupList,
  resolveNativeSessionGroupHost,
  sameGroupSet,
  sessionGroupOptions,
} from './sessionGroups';

interface Item {
  label: string;
  hint?: string;
  danger?: boolean;
  disabled?: boolean;
  onPress: () => void;
}

function Items({ items, disabled = false }: { items: readonly Item[]; disabled?: boolean }) {
  return (
    <View style={styles.list}>
      {items.map((item, index) => (
        <Pressable
          key={item.label}
          accessibilityRole="button"
          accessibilityState={{ disabled: disabled || item.disabled === true }}
          disabled={disabled || item.disabled}
          onPress={item.onPress}
          style={({ pressed }) => [styles.item, index > 0 && styles.divider, pressed && styles.pressed]}
        >
          <Text style={styles.itemLabel(item.danger === true, disabled || item.disabled === true)}>{item.label}</Text>
          {item.hint ? <Text style={styles.meta}>{item.hint}</Text> : null}
        </Pressable>
      ))}
    </View>
  );
}

type SessionStep = 'menu' | 'rename' | 'confirm' | 'move';

/** A session card's ⋮: the cockpit's rename, groups, resume, restart and remove, with remove confirmed first. */
export function SessionMenuSheet({
  session,
  actions,
  onGroups,
  scope,
  stale = false,
  onClose,
}: {
  session: WebTemplateRailSession | null;
  scope?: string;
  stale?: boolean;
  actions: NativeTemplateSessionsActions;
  /** Opens the groups sheet; absent when the phone app cannot change groups. */
  onGroups?: (session: WebTemplateRailSession) => void;
  onClose: () => void;
}) {
  const t = useT();
  const [step, setStep] = useState<SessionStep>('menu');
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const canInteract = session?.canInteract !== false;
  const close = () => {
    if (busy) return;
    setStep('menu');
    setError('');
    onClose();
  };
  const name = session?.name || t('nativeDashboard.sessionMenus.untitled', 'Untitled');
  const remove = async () => {
    if (session === null) return;
    setBusy(true);
    setError('');
    try {
      const result = await actions.removeSession(session.id);
      if (result !== undefined) {
        setError(result.error);
        return;
      }
      setStep('menu');
      onClose();
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : t('nativeDashboard.sessionMenus.removeFailed', 'Could not remove the session.'),
      );
    } finally {
      // A stuck busy flag would also keep this sheet from closing for every other session.
      setBusy(false);
    }
  };
  if (canInteract && step === 'move' && session)
    return (
      <MoveSessionSheet
        name={name}
        workspaceName={session.move?.workspaceName ?? 'this workspace'}
        destinations={session.move?.destinations ?? []}
        blocked={!session.move || session.move.blocked}
        moving={busy}
        error={error}
        onClose={close}
        onMove={async (workspaceId) => {
          if (
            busy ||
            !actions.moveSession ||
            !session.move ||
            session.move.blocked ||
            !session.move.destinations.some((workspace) => workspace.id === workspaceId)
          )
            return;
          setBusy(true);
          setError('');
          try {
            const result = await actions.moveSession(session.id, workspaceId);
            if (result) setError(result.error);
            else {
              setStep('menu');
              onClose();
            }
          } catch (cause) {
            setError(
              cause instanceof Error
                ? cause.message
                : t('nativeDashboard.sessionMenus.moveFailed', 'Could not move the session.'),
            );
          } finally {
            setBusy(false);
          }
        }}
      />
    );
  return (
    <Sheet open={session !== null} onOpenChange={(open) => !open && close()}>
      <SheetContent>
        {session === null ? null : canInteract && step === 'rename' ? (
          <>
            <SheetHeader>
              <SheetTitle>{t('nativeDashboard.sessionMenus.renameTitle', 'Rename session')}</SheetTitle>
            </SheetHeader>
            <SheetBody style={styles.body}>
              <Input
                value={draft}
                onChangeText={setDraft}
                autoFocus
                accessibilityLabel={t('nativeDashboard.sessionMenus.sessionName', 'Session name')}
              />
              <Button
                variant="primary"
                size="lg"
                disabled={draft.trim() === ''}
                onPress={() => {
                  actions.renameSession(session.id, draft);
                  close();
                }}
              >
                {t('nativeDashboard.sessionMenus.rename', 'Rename')}
              </Button>
            </SheetBody>
          </>
        ) : canInteract && step === 'confirm' ? (
          <>
            <SheetHeader>
              <SheetTitle>{t('nativeDashboard.sessionMenus.removeTitle', 'Remove session')}</SheetTitle>
            </SheetHeader>
            <SheetBody style={styles.body}>
              <Text style={styles.text}>
                {richText(
                  t(
                    'nativeDashboard.sessionMenus.removeBody',
                    'This stops {name} and removes it from the list. Anything it is running ends now. You can restore it for 7 days.',
                  ),
                  { name: <Text style={styles.strong}>{name}</Text> },
                )}
              </Text>
              {error ? (
                <Text style={styles.error} accessibilityRole="alert">
                  {error}
                </Text>
              ) : null}
              <Button
                variant="danger"
                size="lg"
                loading={busy}
                loadingLabel={t('nativeDashboard.sessionMenus.removing', 'Removing')}
                onPress={() => void remove()}
              >
                {t('nativeDashboard.sessionMenus.remove', 'Remove')}
              </Button>
              <Button variant="ghost" size="lg" disabled={busy} onPress={() => setStep('menu')}>
                {t('nativeDashboard.sessionMenus.cancel', 'Cancel')}
              </Button>
            </SheetBody>
          </>
        ) : (
          <>
            <SheetHeader>
              <SheetTitle>
                {session?.coordinator
                  ? t('nativeDashboard.sessions.coordinatorBadge', 'Coordinator')
                  : session?.assistant
                    ? t('nativeDashboard.sessions.assistantBadge', 'Assistant')
                    : t('nativeDashboard.sessionMenus.normal', 'Session')}
              </SheetTitle>
            </SheetHeader>
            <SheetBody style={styles.body}>
              <View style={styles.divider} />
              <Text style={styles.meta}>{scope ? `${name} · ${scope}` : name}</Text>
              {error ? (
                <Text style={styles.error} accessibilityRole="alert">
                  {error}
                </Text>
              ) : null}
              <Items
                disabled={busy}
                items={[
                  ...(actions.setSessionPinned && session.pinEligible === true && !stale
                    ? [
                        {
                          label: session.pinned
                            ? t('nativeDashboard.sessionMenus.unpin', 'Unpin session')
                            : t('nativeDashboard.sessionMenus.pin', 'Pin session'),
                          disabled: busy,
                          onPress: async () => {
                            if (busy) return;
                            setBusy(true);
                            setError('');
                            try {
                              const result = await actions.setSessionPinned!(session.id, !session.pinned);
                              if (result) setError(result.error);
                              else onClose();
                            } catch (cause) {
                              setError(
                                cause instanceof Error
                                  ? cause.message
                                  : t(
                                      'nativeDashboard.sessionMenus.pinFailed',
                                      'Could not save pinned sessions on this device.',
                                    ),
                              );
                            } finally {
                              setBusy(false);
                            }
                          },
                        },
                      ]
                    : []),
                  ...(actions.openSessionSharing
                    ? [
                        {
                          label: t('nativeDashboard.sessionMenus.share', 'Share session'),
                          onPress: () => {
                            close();
                            actions.openSessionSharing!(session.id);
                          },
                        },
                      ]
                    : []),
                  ...(canInteract
                    ? [
                        ...(actions.setSessionRole && session.coordinatorEligible === true
                          ? [
                              {
                                label: session.coordinator
                                  ? t('nativeDashboard.sessionMenus.makeRegular', 'Make regular session')
                                  : t('nativeDashboard.sessionMenus.makeCoordinator', 'Make coordinator'),
                                hint:
                                  session.restartBlocked || session.restarting
                                    ? t('nativeDashboard.sessionMenus.roleBlocked', 'Not while a turn runs or restarts')
                                    : undefined,
                                // `running` is display only; restart facts gate the change, as on web.
                                disabled: busy || session.restarting || session.restartBlocked === true,
                                onPress: async () => {
                                  if (busy) return;
                                  setBusy(true);
                                  setError('');
                                  try {
                                    const result = await actions.setSessionRole!(session.id, !session.coordinator);
                                    if (result) setError(result.error);
                                    else onClose();
                                  } catch (cause) {
                                    setError(
                                      cause instanceof Error
                                        ? cause.message
                                        : t('nativeDashboard.sessionMenus.roleFailed', 'Could not change session role'),
                                    );
                                  } finally {
                                    setBusy(false);
                                  }
                                },
                              },
                            ]
                          : []),
                        {
                          label: t('nativeDashboard.sessionMenus.rename', 'Rename'),
                          onPress: () => {
                            setDraft(session.name);
                            setStep('rename');
                          },
                        },
                        ...(onGroups
                          ? [
                              {
                                label: t('nativeDashboard.sessionMenus.groups', 'Groups'),
                                hint: t(
                                  'nativeDashboard.sessionMenus.groupsHint',
                                  'Sessions in a group can message each other',
                                ),
                                onPress: () => {
                                  close();
                                  onGroups(session);
                                },
                              },
                            ]
                          : []),
                        ...(actions.moveSession && session.move
                          ? [
                              {
                                label: t('nativeDashboard.sessionMenus.move', 'Move to workspace…'),
                                disabled: session.restarting || session.move.blocked,
                                onPress: () => setStep('move'),
                              },
                            ]
                          : []),
                        {
                          label: t('nativeDashboard.sessionMenus.restart', 'Restart'),
                          hint: session.restartBlocked
                            ? t('nativeDashboard.sessionMenus.restartBlocked', 'Not while a turn runs')
                            : t('nativeDashboard.sessionMenus.restartHint', 'Reloads extensions'),
                          disabled: session.restarting || session.restartBlocked === true,
                          onPress: () => {
                            close();
                            actions.restartSession(session.id);
                          },
                        },
                        {
                          label: t('nativeDashboard.sessionMenus.remove', 'Remove'),
                          danger: true,
                          onPress: () => setStep('confirm'),
                        },
                      ]
                    : []),
                ]}
              />
            </SheetBody>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}

/** A workspace's ⋮: resume a saved conversation here, or remove the workspace after confirming. */
export function WorkspaceMenuSheet({
  workspace,
  actions,
  onClose,
}: {
  workspace: WebTemplateRailWorkspace | null;
  actions: NativeTemplateSessionsActions;
  onClose: () => void;
}) {
  const t = useT();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const close = () => {
    if (busy) return;
    setConfirming(false);
    setError('');
    onClose();
  };
  const remove = async () => {
    if (workspace === null) return;
    setBusy(true);
    setError('');
    const result = await actions.deleteWorkspace(workspace.id);
    setBusy(false);
    if (result !== undefined) {
      setError(result.error);
      return;
    }
    setConfirming(false);
    onClose();
  };
  return (
    <Sheet open={workspace !== null} onOpenChange={(open) => !open && close()}>
      <SheetContent>
        {workspace === null ? null : confirming ? (
          <>
            <SheetHeader>
              <SheetTitle>{t('nativeDashboard.sessionMenus.removeWorkspaceTitle', 'Remove workspace')}</SheetTitle>
            </SheetHeader>
            <SheetBody style={styles.body}>
              <Text style={styles.text}>
                {richText(
                  t(
                    'nativeDashboard.sessionMenus.removeWorkspaceBody',
                    'This removes {name} and all its sessions from Po. Running work will stop. Files at {root} stay on disk.',
                  ),
                  {
                    name: <Text style={styles.strong}>{workspace.name}</Text>,
                    root: <Text style={styles.mono}>{workspace.root}</Text>,
                  },
                )}
              </Text>
              {error ? (
                <Text style={styles.error} accessibilityRole="alert">
                  {error}
                </Text>
              ) : null}
              <Button
                variant="danger"
                size="lg"
                loading={busy}
                loadingLabel={t('nativeDashboard.sessionMenus.removing', 'Removing')}
                onPress={() => void remove()}
              >
                {t('nativeDashboard.sessionMenus.remove', 'Remove')}
              </Button>
              <Button variant="ghost" size="lg" disabled={busy} onPress={() => setConfirming(false)}>
                {t('nativeDashboard.sessionMenus.cancel', 'Cancel')}
              </Button>
            </SheetBody>
          </>
        ) : (
          <>
            <SheetHeader>
              <SheetTitle numberOfLines={1}>{workspace.name}</SheetTitle>
            </SheetHeader>
            <SheetBody style={styles.body}>
              {error ? (
                <Text style={styles.error} accessibilityRole="alert">
                  {error}
                </Text>
              ) : null}
              <Items
                disabled={busy}
                items={[
                  ...(actions.addCoordinator
                    ? [
                        {
                          label: t('nativeDashboard.sessionMenus.addBot', 'Add assistant'),
                          disabled: busy || !workspace.available,
                          onPress: async () => {
                            if (busy) return;
                            setBusy(true);
                            setError('');
                            try {
                              const result = await actions.addCoordinator!(workspace.id);
                              if (result) setError(result.error);
                              else onClose();
                            } catch (cause) {
                              setError(
                                cause instanceof Error
                                  ? cause.message
                                  : t('nativeDashboard.sessionMenus.addBotFailed', 'Could not add assistant'),
                              );
                            } finally {
                              setBusy(false);
                            }
                          },
                        },
                      ]
                    : []),
                  {
                    label: t('nativeDashboard.sessionMenus.resume', 'Resume session'),
                    disabled: !workspace.available,
                    onPress: () => {
                      close();
                      actions.resumeInWorkspace(workspace.id);
                    },
                  },
                  {
                    label: t('nativeDashboard.sessionMenus.removeWorkspace', 'Remove workspace'),
                    danger: true,
                    onPress: () => setConfirming(true),
                  },
                ]}
              />
            </SheetBody>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}

export type SessionGroupsActions = Required<
  Pick<NativeTemplateSessionsActions, 'setSessionGroups' | 'renameGroup' | 'deleteGroup'>
> &
  Pick<NativeTemplateSessionsActions, 'refreshHostSessions'>;

interface NativeGroupBulkNotice {
  tone: 'status' | 'warning' | 'error';
  message: string;
  detail?: string;
  canRefresh?: boolean;
  canRetry?: boolean;
  refreshing?: boolean;
}

type NativePendingBulkAction =
  | { kind: 'rename'; from: string; to: string; hostId: string | undefined }
  | { kind: 'delete'; name: string; hostId: string | undefined };

function diffGroupSets(baseline: readonly string[], latest: readonly string[]): { added: string[]; removed: string[] } {
  const baseSet = new Set(normalizeGroupList(baseline));
  const latestSet = new Set(normalizeGroupList(latest));
  return {
    added: [...latestSet].filter((name) => !baseSet.has(name)),
    removed: [...baseSet].filter((name) => !latestSet.has(name)),
  };
}

/**
 * Mobile Session Groups sheet separating deferred Session membership edits from immediate
 * Host-level group management, with explicit host targeting, pre-dismiss dirty guard,
 * 4-part draft/baseline/latest state, optimistic echo handling, and 6 structured bulk outcomes.
 */
export function SessionGroupsSheet({
  session,
  sessions,
  actions,
  hostPresentation,
  workspaceLabel,
  offline = false,
  onClose,
}: {
  session: WebTemplateRailSession | null;
  /** Every listed session across workspaces, including disconnected hosts so drafts survive offline. */
  sessions: readonly WebTemplateRailSession[];
  actions: SessionGroupsActions;
  hostPresentation?: NativeTemplateSessionsProps['hostPresentation'];
  workspaceLabel?: string;
  offline?: boolean;
  onClose: () => void;
}) {
  const t = useT();
  const [targetId, setTargetId] = useState<string | null>(null);
  const [lastSession, setLastSession] = useState<WebTemplateRailSession | null>(null);
  const [view, setView] = useState<'session' | 'manage'>('session');
  const [baseline, setBaseline] = useState<string[]>([]);
  const [draft, setDraft] = useState<string[]>([]);
  const [query, setQuery] = useState('');
  const [renaming, setRenaming] = useState<{ group: string; draft: string }>();
  const [deleting, setDeleting] = useState<string>();
  const [confirmDiscard, setConfirmDiscard] = useState<'close' | 'manage'>();
  const [conflictExpanded, setConflictExpanded] = useState(false);
  const [bulkNotice, setBulkNotice] = useState<NativeGroupBulkNotice>();
  const [lastBulkAction, setLastBulkAction] = useState<NativePendingBulkAction>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [readOnly, setReadOnly] = useState(false);
  const epochRef = useRef(0);
  const busyRef = useRef(false);
  const pendingSaveEchoRef = useRef<{ sessionId: string; groups: readonly string[]; epoch: number } | null>(null);

  const resetForSession = (next: WebTemplateRailSession | null) => {
    epochRef.current += 1;
    busyRef.current = false;
    pendingSaveEchoRef.current = null;
    const normalized = normalizeGroupList(next?.groups);
    setTargetId(next?.id ?? null);
    setLastSession(next);
    setView('session');
    setBaseline(normalized);
    setDraft(normalized);
    setQuery('');
    setRenaming(undefined);
    setDeleting(undefined);
    setConfirmDiscard(undefined);
    setConflictExpanded(false);
    setBulkNotice(undefined);
    setLastBulkAction(undefined);
    setError('');
    setBusy(false);
    setReadOnly(false);
  };

  // Opening a new session resets cleanly; losing a session mid-edit is handled by the revocation policy below.
  if (session !== null && session.id !== targetId) {
    resetForSession(session);
  } else if (session === null && targetId !== null && !readOnly) {
    const isDirtyNow = !sameGroupSet(draft, baseline);
    if (!isDirtyNow && bulkNotice === undefined) {
      resetForSession(null);
    } else {
      setReadOnly(true);
      setConfirmDiscard(undefined);
      setRenaming(undefined);
      setDeleting(undefined);
    }
  } else if (session !== null && session !== lastSession) {
    setLastSession(session);
  }

  const activeSession = session ?? (readOnly ? lastSession : null);
  const latest = useMemo(() => normalizeGroupList(session?.groups), [session?.groups]);
  const dirty = !sameGroupSet(draft, baseline);

  const hostResolution = useMemo(
    () =>
      activeSession === null
        ? ({ kind: 'unknown' } as const)
        : resolveNativeSessionGroupHost(activeSession.id, hostPresentation),
    [activeSession, hostPresentation],
  );
  const unknownHost = hostResolution.kind === 'unknown';
  const ownerHostId = hostResolution.kind === 'resolved' ? hostResolution.hostId : undefined;
  const hostLabel =
    hostResolution.kind === 'resolved'
      ? hostResolution.hostLabel
      : t('nativeDashboard.sessionGroups.thisComputer', 'This computer');
  const isOffline = offline || (hostResolution.kind === 'resolved' && !hostResolution.connected);
  const revokedNow = session === null || session.canInteract === false;

  useEffect(() => {
    if (targetId === null) return;
    if (revokedNow) {
      if (!dirty && bulkNotice === undefined) {
        resetForSession(null);
        onClose();
      } else if (!readOnly) {
        setReadOnly(true);
        setConfirmDiscard(undefined);
        setRenaming(undefined);
        setDeleting(undefined);
      }
    } else if (readOnly) {
      setReadOnly(false);
    }
  }, [targetId, revokedNow, dirty, bulkNotice, readOnly, onClose]);

  const isLocalSaveEcho =
    pendingSaveEchoRef.current !== null &&
    pendingSaveEchoRef.current.sessionId === session?.id &&
    pendingSaveEchoRef.current.epoch === epochRef.current &&
    sameGroupSet(latest, pendingSaveEchoRef.current.groups);

  const remoteChanged = !revokedNow && !isLocalSaveEcho && !sameGroupSet(latest, baseline);

  useEffect(() => {
    if (targetId === null || !remoteChanged) {
      if (!remoteChanged) setConflictExpanded(false);
      return;
    }
    if (!dirty) {
      setBaseline(latest);
      setDraft(latest);
    }
  }, [targetId, remoteChanged, dirty, latest]);

  const remoteConflict =
    dirty && remoteChanged ? { ...diffGroupSets(baseline, latest), expanded: conflictExpanded } : undefined;

  const peerSessions = useMemo(
    () =>
      activeSession === null ? [] : filterHostPeerSessions(sessions, activeSession, hostResolution, hostPresentation),
    [sessions, activeSession, hostResolution, hostPresentation],
  );

  const options = useMemo(
    () => (activeSession === null ? [] : sessionGroupOptions(peerSessions, activeSession.id, draft)),
    [peerSessions, activeSession, draft],
  );
  const persistedHostOptions = useMemo(
    () => (activeSession === null ? [] : sessionGroupOptions(peerSessions, activeSession.id, [])),
    [peerSessions, activeSession],
  );

  const sessionName = activeSession?.name || t('nativeDashboard.sessionMenus.untitled', 'Untitled');
  const scopeLabel = unknownHost
    ? workspaceLabel || t('nativeDashboard.sessionGroups.unknownComputer', 'Unknown computer')
    : workspaceLabel
      ? `${workspaceLabel} · ${hostLabel}`
      : hostLabel;

  const finishClose = () => {
    resetForSession(null);
    onClose();
  };

  const requestClose = () => {
    if (busyRef.current) return;
    if (view === 'session' && dirty && !readOnly) {
      setConfirmDiscard('close');
      return;
    }
    finishClose();
  };

  const requestManage = () => {
    if (busyRef.current || unknownHost || isOffline || readOnly) return;
    if (dirty) {
      setConfirmDiscard('manage');
      return;
    }
    setError('');
    setBulkNotice(undefined);
    setView('manage');
  };

  const rowCancel = () => {
    setRenaming(undefined);
    setDeleting(undefined);
  };

  const typed = normalizeSessionGroupName(query);
  const typedLower = typed.toLowerCase();
  const shown =
    typed === ''
      ? options
      : options.filter((group) => normalizeSessionGroupName(group.name).toLowerCase().includes(typedLower));
  const exactMatch =
    typed === '' ? undefined : options.find((group) => normalizeSessionGroupName(group.name) === typed);
  const canCreate = typed !== '' && exactMatch === undefined;
  const problem = canCreate ? createProblem(typed, draft.length) : undefined;

  const toggle = (group: string) => {
    if (busyRef.current || readOnly) return;
    setError('');
    const normalized = normalizeSessionGroupName(group);
    if (draft.includes(normalized)) setDraft(draft.filter((name) => name !== normalized));
    else if (draft.length >= MAX_SESSION_GROUPS) setError(createProblem('', draft.length) ?? '');
    else setDraft([...draft, normalized]);
  };

  const create = () => {
    if (busyRef.current || readOnly || !canCreate || problem !== undefined) return;
    setError('');
    setDraft([...draft, typed]);
    setQuery('');
  };

  const refreshHostGroups = async (hostId: string | undefined) => {
    if (unknownHost || actions.refreshHostSessions === undefined) return { error: 'Refresh unavailable.' };
    const reqEpoch = epochRef.current;
    setBulkNotice((current) => (current === undefined ? current : { ...current, refreshing: true }));
    try {
      const result = await actions.refreshHostSessions(hostId);
      if (epochRef.current !== reqEpoch) return result;
      if (result === undefined) {
        setBulkNotice({
          tone: 'status',
          message: t('nativeDashboard.sessionGroups.refreshed', 'Group list refreshed from {host}.', {
            host: hostLabel,
          }),
        });
      } else {
        setBulkNotice((current) => ({
          tone: 'error',
          message:
            current?.message ??
            t(
              'nativeDashboard.sessionGroups.refreshFailed',
              'Could not refresh groups from {host}; check connection before retrying.',
              { host: hostLabel },
            ),
          detail: t(
            'nativeDashboard.sessionGroups.refreshFailed',
            'Could not refresh groups from {host}; check connection before retrying.',
            { host: hostLabel },
          ),
          canRefresh: true,
          canRetry: current?.canRetry,
          refreshing: false,
        }));
      }
      return result;
    } catch {
      if (epochRef.current === reqEpoch) {
        setBulkNotice((current) => ({
          tone: 'error',
          message:
            current?.message ??
            t(
              'nativeDashboard.sessionGroups.refreshFailed',
              'Could not refresh groups from {host}; check connection before retrying.',
              { host: hostLabel },
            ),
          detail: t(
            'nativeDashboard.sessionGroups.refreshFailed',
            'Could not refresh groups from {host}; check connection before retrying.',
            { host: hostLabel },
          ),
          canRefresh: true,
          canRetry: current?.canRetry,
          refreshing: false,
        }));
      }
      return { error: 'Refresh failed.' };
    }
  };

  const executeBulkAction = async (action: NativePendingBulkAction) => {
    if (busyRef.current || unknownHost || isOffline || readOnly) return;
    const reqEpoch = epochRef.current;
    busyRef.current = true;
    setBusy(true);
    setError('');
    setBulkNotice(undefined);
    setLastBulkAction(action);
    const groupLabel = action.kind === 'rename' ? action.from : action.name;

    try {
      const raw: SessionGroupBulkResult | { error: string } | undefined =
        action.kind === 'rename'
          ? await actions.renameGroup(action.from, action.to, action.hostId)
          : await actions.deleteGroup(action.name, action.hostId);
      if (epochRef.current !== reqEpoch) return;
      const result = normalizeSessionGroupBulkOutcome(raw);

      if ('ok' in result) {
        rowCancel();
        if (result.sessions === 0) {
          setBulkNotice({
            tone: 'warning',
            message: t(
              'nativeDashboard.sessionGroups.noneWritable',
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
              ? t('nativeDashboard.sessionGroups.bulkUpdatedOne', 'Updated 1 session on {host}.', { host: hostLabel })
              : t('nativeDashboard.sessionGroups.bulkUpdatedMany', 'Updated {count} sessions on {host}.', {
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
          'nativeDashboard.sessionGroups.bulkPartial',
          'Updated {updated} sessions on {host}; {failedCount} failed.',
          { updated, host: hostLabel, failedCount },
        );
        if (actions.refreshHostSessions === undefined) {
          setBulkNotice({ tone: 'warning', message: summary });
          return;
        }
        setBulkNotice({ tone: 'warning', message: summary, refreshing: true });
        const refreshed = await actions.refreshHostSessions(action.hostId).catch(() => ({ error: 'Refresh failed.' }));
        if (epochRef.current !== reqEpoch) return;
        if (refreshed === undefined) {
          setBulkNotice({
            tone: 'warning',
            message: summary,
            detail: t(
              'nativeDashboard.sessionGroups.partialRefreshed',
              'Group list refreshed from {host}. Review remaining members before retrying.',
              { host: hostLabel },
            ),
          });
        } else {
          setBulkNotice({
            tone: 'error',
            message: summary,
            detail: t(
              'nativeDashboard.sessionGroups.refreshFailed',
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
            'nativeDashboard.sessionGroups.bulkUnreachable',
            'Could not reach {host}. Refresh groups to check whether the change applied before retrying.',
            { host: hostLabel },
          ),
          canRefresh: actions.refreshHostSessions !== undefined,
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
          'nativeDashboard.sessionGroups.bulkFailedUnknown',
          'Could not confirm whether {host} finished updating “{name}”. {error} Refresh groups from {host} before retrying.',
          { host: hostLabel, name: groupLabel, error: result.error },
        ),
        canRefresh: actions.refreshHostSessions !== undefined,
        canRetry: true,
      });
    } catch {
      if (epochRef.current !== reqEpoch) return;
      setBulkNotice({
        tone: 'error',
        message: t(
          'nativeDashboard.sessionGroups.bulkUnreachable',
          'Could not reach {host}. Refresh groups to check whether the change applied before retrying.',
          { host: hostLabel },
        ),
        canRefresh: actions.refreshHostSessions !== undefined,
      });
    } finally {
      if (epochRef.current === reqEpoch) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  };

  const renameConfirm = () => {
    if (renaming === undefined || unknownHost || isOffline || readOnly) return;
    const to = normalizeSessionGroupName(renaming.draft);
    if (to === '' || to === renaming.group) return rowCancel();
    if (to.length > MAX_SESSION_GROUP_LENGTH) {
      setError(
        t('nativeDashboard.sessionGroups.nameTooLong', 'Group names are at most {max} characters.', {
          max: MAX_SESSION_GROUP_LENGTH,
        }),
      );
      return;
    }
    void executeBulkAction({ kind: 'rename', from: renaming.group, to, hostId: ownerHostId });
  };

  const deleteConfirm = () => {
    if (deleting === undefined || unknownHost || isOffline || readOnly) return;
    void executeBulkAction({ kind: 'delete', name: deleting, hostId: ownerHostId });
  };

  const saveMembership = async () => {
    if (activeSession === null || busyRef.current || !dirty || isOffline || readOnly || remoteConflict !== undefined)
      return;
    const reqEpoch = epochRef.current;
    const targetSessionId = activeSession.id;
    const nextGroups = [...draft];
    busyRef.current = true;
    setBusy(true);
    setError('');
    pendingSaveEchoRef.current = { sessionId: targetSessionId, groups: nextGroups, epoch: reqEpoch };
    try {
      const result = await actions.setSessionGroups(targetSessionId, nextGroups);
      if (epochRef.current !== reqEpoch) return;
      if (result === undefined) {
        finishClose();
      } else {
        pendingSaveEchoRef.current = null;
        setError(result.error);
      }
    } catch {
      if (epochRef.current !== reqEpoch) return;
      pendingSaveEchoRef.current = null;
      setError(t('nativeDashboard.sessionGroups.saveFailed', 'Could not save session groups. Try again.'));
    } finally {
      if (epochRef.current === reqEpoch) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  };

  const sheetOpen = activeSession !== null && (readOnly || session?.canInteract !== false);
  const renameTo = renaming === undefined ? '' : normalizeSessionGroupName(renaming.draft);
  const renameTooLong = renameTo.length > MAX_SESSION_GROUP_LENGTH;
  const renameMerges =
    renaming !== undefined &&
    renameTo !== '' &&
    renameTo !== renaming.group &&
    persistedHostOptions.some((group) => group.name === renameTo);

  const footer =
    activeSession === null ? undefined : view === 'manage' ? (
      <SheetFooter style={styles.sheetFooter}>
        <Button
          variant="outline"
          size="md"
          disabled={busy}
          onPress={() => {
            if (busyRef.current) return;
            rowCancel();
            setError('');
            setBulkNotice(undefined);
            setView('session');
          }}
          style={styles.touchButton}
        >
          {t('nativeDashboard.sessionGroups.back', 'Back')}
        </Button>
        <Button variant="primary" size="md" disabled={busy} onPress={finishClose} style={styles.touchButton}>
          {t('nativeDashboard.sessionGroups.done', 'Done')}
        </Button>
      </SheetFooter>
    ) : readOnly ? (
      <SheetFooter style={styles.sheetFooter}>
        <Button variant="primary" size="md" onPress={finishClose} style={styles.touchButton}>
          {t('nativeDashboard.sessionGroups.close', 'Close')}
        </Button>
      </SheetFooter>
    ) : (
      <SheetFooter style={styles.sheetFooter}>
        <Button variant="outline" size="md" disabled={busy} onPress={requestClose} style={styles.touchButton}>
          {t('nativeDashboard.sessionMenus.cancel', 'Cancel')}
        </Button>
        <Button
          variant="primary"
          size="md"
          loading={busy && renaming === undefined && deleting === undefined}
          loadingLabel={t('nativeDashboard.sessionGroups.saving', 'Saving')}
          disabled={!dirty || busy || isOffline || readOnly || remoteConflict !== undefined}
          onPress={() => void saveMembership()}
          style={styles.touchButton}
        >
          {t('nativeDashboard.sessionGroups.saveChanges', 'Save changes')}
        </Button>
      </SheetFooter>
    );

  return (
    <Sheet open={sheetOpen} onOpenChange={(open) => !open && requestClose()}>
      <SheetContent keep={dirty || busy} dismissible={!(dirty || busy)} onCloseAttempt={requestClose} footer={footer}>
        {activeSession === null ? null : view === 'manage' ? (
          <>
            <SheetHeader>
              <View style={styles.headerText}>
                <SheetTitle>
                  {t('nativeDashboard.sessionGroups.manageTitle', 'Manage groups on {host}', { host: hostLabel })}
                </SheetTitle>
                <Text style={styles.meta}>
                  {t(
                    'nativeDashboard.sessionGroups.manageSubtitle',
                    'Changes apply immediately to writable sessions across workspaces on {host}.',
                    { host: hostLabel },
                  )}
                </Text>
              </View>
            </SheetHeader>
            <SheetBody style={styles.body}>
              {isOffline ? (
                <View style={styles.warningBanner}>
                  <Text style={styles.warningText}>
                    {t(
                      'nativeDashboard.sessionGroups.manageOffline',
                      '{host} is offline. Reconnect to rename or remove groups on this computer.',
                      { host: hostLabel },
                    )}
                  </Text>
                </View>
              ) : null}

              {bulkNotice === undefined ? null : (
                <View
                  accessibilityRole={bulkNotice.tone === 'error' ? 'alert' : undefined}
                  style={
                    bulkNotice.tone === 'error'
                      ? styles.errorBanner
                      : bulkNotice.tone === 'warning'
                        ? styles.warningBanner
                        : styles.statusBanner
                  }
                >
                  <Text
                    style={
                      bulkNotice.tone === 'error'
                        ? styles.error
                        : bulkNotice.tone === 'warning'
                          ? styles.warningText
                          : styles.statusText
                    }
                  >
                    {bulkNotice.message}
                  </Text>
                  {bulkNotice.detail ? <Text style={styles.text}>{bulkNotice.detail}</Text> : null}
                  {bulkNotice.canRefresh || bulkNotice.canRetry ? (
                    <View style={styles.bannerActions}>
                      {bulkNotice.canRefresh ? (
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={busy || bulkNotice.refreshing || isOffline}
                          onPress={() => void refreshHostGroups(lastBulkAction?.hostId ?? ownerHostId)}
                          style={styles.touchButton}
                        >
                          {bulkNotice.refreshing
                            ? t('nativeDashboard.sessionGroups.refreshing', 'Refreshing...')
                            : t('nativeDashboard.sessionGroups.refreshGroups', 'Refresh groups')}
                        </Button>
                      ) : null}
                      {bulkNotice.canRetry ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={busy || bulkNotice.refreshing || isOffline}
                          onPress={() => {
                            if (lastBulkAction !== undefined) void executeBulkAction(lastBulkAction);
                          }}
                          style={styles.touchButton}
                        >
                          {t('nativeDashboard.sessionGroups.retry', 'Retry')}
                        </Button>
                      ) : null}
                    </View>
                  ) : null}
                </View>
              )}

              {persistedHostOptions.length === 0 ? (
                <Text style={styles.meta}>
                  {t(
                    'nativeDashboard.sessionGroups.manageEmpty',
                    'No groups on {host} yet. Create one in session membership first.',
                    { host: hostLabel },
                  )}
                </Text>
              ) : (
                <View style={styles.list}>
                  {persistedHostOptions.map((group, index) => {
                    const edge = index > 0 && styles.divider;
                    const countLabel =
                      group.totalMembers === 1
                        ? t('nativeDashboard.sessionGroups.sessionCountOne', '1 session')
                        : t('nativeDashboard.sessionGroups.sessionCountMany', '{count} sessions', {
                            count: group.totalMembers,
                          });
                    if (renaming?.group === group.name) {
                      return (
                        <View key={group.name} style={[styles.rowEdit, edge]}>
                          <Input
                            value={renaming.draft}
                            onChangeText={(nextDraft) => setRenaming({ ...renaming, draft: nextDraft })}
                            autoFocus
                            autoCapitalize="none"
                            autoCorrect={false}
                            returnKeyType="done"
                            onSubmitEditing={renameConfirm}
                            accessibilityLabel={t('nativeDashboard.sessionGroups.renameGroup', 'Rename {name}', {
                              name: group.name,
                            })}
                          />
                          {renameTooLong ? (
                            <Text style={styles.error} accessibilityRole="alert">
                              {t(
                                'nativeDashboard.sessionGroups.nameTooLong',
                                'Group names are at most {max} characters.',
                                { max: MAX_SESSION_GROUP_LENGTH },
                              )}
                            </Text>
                          ) : renameMerges ? (
                            <View style={styles.warningBanner}>
                              <Text style={styles.warningText}>
                                {t(
                                  'nativeDashboard.sessionGroups.renameMergeWarning',
                                  '“{to}” already exists on {host}. Renaming merges both groups and allows their sessions to message each other.',
                                  { to: renameTo, host: hostLabel },
                                )}
                              </Text>
                            </View>
                          ) : (
                            <Text style={styles.meta}>
                              {t(
                                'nativeDashboard.sessionGroups.renameHostHint',
                                'Rename “{from}” to “{to}” on {host}? This updates writable sessions across workspaces on this computer immediately.',
                                { from: group.name, to: renameTo || group.name, host: hostLabel },
                              )}
                            </Text>
                          )}
                          <View style={styles.rowActions}>
                            <Button
                              variant="ghost"
                              size="sm"
                              disabled={busy}
                              onPress={rowCancel}
                              style={styles.touchButton}
                            >
                              {t('nativeDashboard.sessionMenus.cancel', 'Cancel')}
                            </Button>
                            <Button
                              variant={renameMerges ? 'danger' : 'primary'}
                              size="sm"
                              disabled={
                                busy || isOffline || renameTo === '' || renameTooLong || renameTo === group.name
                              }
                              loading={busy}
                              loadingLabel={t('nativeDashboard.sessionGroups.renaming', 'Renaming')}
                              onPress={renameConfirm}
                              style={styles.touchButton}
                            >
                              {renameMerges
                                ? t('nativeDashboard.sessionGroups.mergeConfirm', 'Merge groups')
                                : t('nativeDashboard.sessionMenus.rename', 'Rename')}
                            </Button>
                          </View>
                        </View>
                      );
                    }
                    if (deleting === group.name) {
                      return (
                        <View key={group.name} style={[styles.rowEdit, edge]}>
                          <Text style={styles.text}>
                            {richText(
                              t(
                                'nativeDashboard.sessionGroups.deleteHostConfirm',
                                'Remove {name} from {host}? This removes it from writable sessions across workspaces on this computer immediately.',
                              ),
                              {
                                name: <Text style={styles.strong}>{group.name}</Text>,
                                host: <Text style={styles.strong}>{hostLabel}</Text>,
                              },
                            )}
                          </Text>
                          <View style={styles.rowActions}>
                            <Button
                              variant="ghost"
                              size="sm"
                              disabled={busy}
                              onPress={rowCancel}
                              style={styles.touchButton}
                            >
                              {t('nativeDashboard.sessionMenus.cancel', 'Cancel')}
                            </Button>
                            <Button
                              variant="danger"
                              size="sm"
                              disabled={busy || isOffline}
                              loading={busy}
                              loadingLabel={t('nativeDashboard.sessionGroups.deleting', 'Deleting')}
                              onPress={deleteConfirm}
                              style={styles.touchButton}
                            >
                              {t('nativeDashboard.sessionGroups.delete', 'Delete')}
                            </Button>
                          </View>
                        </View>
                      );
                    }
                    return (
                      <View key={group.name} style={[styles.manageRow, edge]}>
                        <View style={styles.manageInfo}>
                          <Text style={styles.strong}>{group.name}</Text>
                          <Text style={styles.meta}>{countLabel}</Text>
                        </View>
                        <View style={styles.rowActions}>
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={busy || isOffline}
                            accessibilityLabel={t('nativeDashboard.sessionGroups.renameGroup', 'Rename {name}', {
                              name: group.name,
                            })}
                            onPress={() => {
                              setDeleting(undefined);
                              setError('');
                              setRenaming({ group: group.name, draft: group.name });
                            }}
                            style={styles.touchButton}
                          >
                            {t('nativeDashboard.sessionMenus.rename', 'Rename')}
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={busy || isOffline}
                            accessibilityLabel={t('nativeDashboard.sessionGroups.deleteGroup', 'Delete {name}', {
                              name: group.name,
                            })}
                            onPress={() => {
                              setRenaming(undefined);
                              setError('');
                              setDeleting(group.name);
                            }}
                            style={styles.touchButton}
                          >
                            {t('nativeDashboard.sessionGroups.delete', 'Delete')}
                          </Button>
                        </View>
                      </View>
                    );
                  })}
                </View>
              )}

              {error ? (
                <Text style={styles.error} accessibilityRole="alert">
                  {error}
                </Text>
              ) : null}
            </SheetBody>
          </>
        ) : (
          <>
            <SheetHeader>
              <View style={styles.headerText}>
                <SheetTitle>
                  {t('nativeDashboard.sessionGroups.titleFor', 'Groups for {session}', { session: sessionName })}
                </SheetTitle>
                <Text style={styles.meta}>{scopeLabel}</Text>
              </View>
            </SheetHeader>
            <SheetBody style={styles.body}>
              <Text style={styles.meta}>
                {t('nativeDashboard.sessionGroups.intro', 'Sessions that share a group can message each other.')}
              </Text>

              <Button
                variant="outline"
                size="sm"
                disabled={unknownHost || isOffline || readOnly || busy}
                onPress={requestManage}
                style={styles.touchButton}
              >
                {t('nativeDashboard.sessionGroups.manageLink', 'Manage groups on {host}', { host: hostLabel })}
              </Button>

              {readOnly ? (
                <View style={styles.errorBanner} accessibilityRole="alert">
                  <Text style={styles.error}>
                    {t('nativeDashboard.sessionGroups.revoked', 'You can no longer edit groups for this session.')}
                  </Text>
                </View>
              ) : unknownHost ? (
                <View style={styles.warningBanner}>
                  <Text style={styles.warningText}>
                    {t(
                      'nativeDashboard.sessionGroups.unknownHostNotice',
                      'Could not determine which computer owns this session. Host-wide group management is unavailable.',
                    )}
                  </Text>
                </View>
              ) : isOffline ? (
                <View style={styles.warningBanner}>
                  <Text style={styles.warningText}>
                    {t(
                      'nativeDashboard.sessionGroups.offlineDraft',
                      '{host} is offline. Reconnect to save your draft, or discard changes.',
                      { host: hostLabel },
                    )}
                  </Text>
                </View>
              ) : null}

              {!readOnly && remoteConflict !== undefined ? (
                <View style={styles.warningBanner}>
                  <Text style={styles.warningText}>
                    {t(
                      'nativeDashboard.sessionGroups.conflictTitle',
                      'Groups changed elsewhere while you were editing.',
                    )}
                  </Text>
                  <Button
                    variant="ghost"
                    size="sm"
                    onPress={() => setConflictExpanded((current) => !current)}
                    style={styles.touchButton}
                  >
                    {t('nativeDashboard.sessionGroups.reviewLatest', 'Review latest groups')}
                  </Button>
                  {remoteConflict.expanded ? (
                    <View style={styles.conflictDiff}>
                      {remoteConflict.added.length > 0 ? (
                        <Text style={styles.text}>
                          {t('nativeDashboard.sessionGroups.conflictAdded', 'Added elsewhere: {groups}', {
                            groups: remoteConflict.added.join(', '),
                          })}
                        </Text>
                      ) : null}
                      {remoteConflict.removed.length > 0 ? (
                        <Text style={styles.text}>
                          {t('nativeDashboard.sessionGroups.conflictRemoved', 'Removed elsewhere: {groups}', {
                            groups: remoteConflict.removed.join(', '),
                          })}
                        </Text>
                      ) : null}
                    </View>
                  ) : null}
                  <View style={styles.bannerActions}>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busy}
                      onPress={() => {
                        setBaseline(latest);
                        setDraft(latest);
                        setConflictExpanded(false);
                        setError('');
                      }}
                      style={styles.touchButton}
                    >
                      {t('nativeDashboard.sessionGroups.useLatest', 'Use latest')}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={busy}
                      onPress={() => {
                        setBaseline(latest);
                        setConflictExpanded(false);
                        setError('');
                      }}
                      style={styles.touchButton}
                    >
                      {t('nativeDashboard.sessionGroups.keepDraft', 'Keep my draft')}
                    </Button>
                  </View>
                </View>
              ) : null}

              {confirmDiscard === undefined ? null : (
                <View style={styles.warningBanner} accessibilityRole="alert">
                  <Text style={styles.strong}>
                    {confirmDiscard === 'manage'
                      ? t(
                          'nativeDashboard.sessionGroups.discardToManage',
                          'Discard unsaved membership changes before managing groups on {host}?',
                          { host: hostLabel },
                        )
                      : t(
                          'nativeDashboard.sessionGroups.discardToClose',
                          'Discard unsaved group changes for {session}?',
                          {
                            session: sessionName,
                          },
                        )}
                  </Text>
                  <View style={styles.bannerActions}>
                    <Button
                      variant="outline"
                      size="sm"
                      onPress={() => setConfirmDiscard(undefined)}
                      style={styles.touchButton}
                    >
                      {t('nativeDashboard.sessionGroups.keepEditing', 'Keep editing')}
                    </Button>
                    <Button
                      variant="danger"
                      size="sm"
                      onPress={() => {
                        const target = confirmDiscard;
                        setConfirmDiscard(undefined);
                        setDraft(latest);
                        setBaseline(latest);
                        setError('');
                        if (target === 'manage') {
                          setBulkNotice(undefined);
                          setView('manage');
                        } else {
                          finishClose();
                        }
                      }}
                      style={styles.touchButton}
                    >
                      {t('nativeDashboard.sessionGroups.discardChanges', 'Discard changes')}
                    </Button>
                  </View>
                </View>
              )}

              {draft.length > 0 ? (
                <View style={styles.selectedStrip}>
                  {draft.map((name) => (
                    <Badge key={name} tone="neutral" size="sm" style={styles.selectedChip}>
                      <Text style={styles.selectedChipLabel}>{name}</Text>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={t('nativeDashboard.sessionGroups.removeChip', 'Remove {name}', { name })}
                        disabled={busy || readOnly}
                        onPress={() => toggle(name)}
                        style={styles.chipRemove}
                      >
                        <CloseIcon size={12} color="dim" />
                      </Pressable>
                    </Badge>
                  ))}
                </View>
              ) : null}

              <Input
                value={query}
                onChangeText={setQuery}
                disabled={busy || readOnly}
                placeholder={
                  draft.length === 0
                    ? t('nativeDashboard.sessionGroups.find', 'Find or create a group')
                    : t('nativeDashboard.sessionGroups.addAnother', 'Filter or create another group')
                }
                autoCapitalize="none"
                autoCorrect={false}
                returnKeyType="done"
                onSubmitEditing={() => Keyboard.dismiss()}
                accessibilityLabel={t('nativeDashboard.sessionGroups.find', 'Find or create a group')}
              />

              {shown.length > 0 || canCreate ? (
                <View style={styles.list}>
                  {shown.map((group, index) => {
                    const on = draft.includes(group.name);
                    const edge = index > 0 && styles.divider;
                    return (
                      <ListRow
                        key={group.name}
                        title={group.name}
                        description={
                          group.members.length === 0
                            ? t('nativeDashboard.sessionGroups.noMembers', 'No other sessions yet')
                            : group.members.join(', ')
                        }
                        selected={on}
                        disabled={busy || readOnly}
                        leading={<View style={styles.check}>{on ? <CheckIcon size={16} color="green" /> : null}</View>}
                        disclosure={false}
                        onPress={() => toggle(group.name)}
                        style={edge}
                      />
                    );
                  })}
                  {canCreate ? (
                    <ListRow
                      title={
                        <Text style={styles.create(problem === undefined)}>
                          {t('nativeDashboard.sessionGroups.create', 'Create group “{name}”', { name: typed })}
                        </Text>
                      }
                      description={problem === undefined ? undefined : <Text style={styles.error}>{problem}</Text>}
                      leading={<PlusIcon size={16} color={problem === undefined ? 'hi' : 'faint'} />}
                      disabled={problem !== undefined || busy || readOnly}
                      disclosure={false}
                      onPress={create}
                      style={shown.length > 0 && styles.divider}
                    />
                  ) : null}
                </View>
              ) : (
                <Text style={styles.meta}>
                  {t(
                    'nativeDashboard.sessionGroups.emptyCatalog',
                    'No groups on {host} yet. Type a name above to create one.',
                    { host: hostLabel },
                  )}
                </Text>
              )}

              <Text style={styles.meta}>
                {t('nativeDashboard.sessionGroups.count', '{count} of {max} groups', {
                  count: draft.length,
                  max: MAX_SESSION_GROUPS,
                })}
              </Text>
              {error ? (
                <Text style={styles.error} accessibilityRole="alert">
                  {error}
                </Text>
              ) : null}
            </SheetBody>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}

/** A pending setup's ⋮: it has no runtime, so removing it is the only action, as in the cockpit. */
export function SetupMenuSheet({
  target,
  removePendingSetup,
  onClose,
}: {
  target: { sessionId: string; setup: WebTemplateRailPendingSetup } | null;
  removePendingSetup: NonNullable<NativeTemplateSessionsActions['removePendingSetup']>;
  onClose: () => void;
}) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const close = () => {
    if (busy) return;
    setError('');
    onClose();
  };
  const remove = async () => {
    if (target === null) return;
    setBusy(true);
    setError('');
    const result = await removePendingSetup(target.sessionId, target.setup.id);
    setBusy(false);
    if (result === undefined) onClose();
    else setError(result.error);
  };
  return (
    <Sheet open={target !== null} onOpenChange={(open) => !open && close()}>
      <SheetContent>
        {target === null ? null : (
          <>
            <SheetHeader>
              <SheetTitle numberOfLines={1}>{target.setup.name}</SheetTitle>
            </SheetHeader>
            <SheetBody style={styles.body}>
              <Items
                items={[
                  {
                    label: busy
                      ? t('nativeDashboard.sessionMenus.removingSetup', 'Removing…')
                      : t('nativeDashboard.sessionMenus.removeSetup', 'Remove setup'),
                    danger: true,
                    disabled: busy,
                    onPress: () => void remove(),
                  },
                ]}
              />
              {error ? (
                <Text style={styles.error} accessibilityRole="alert">
                  {error}
                </Text>
              ) : null}
            </SheetBody>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}
const SUGGESTION_DEBOUNCE_MS = 120;
const TRAILING_SEPARATORS = /\/+$/u;

function folderName(path: string): string {
  const trimmed = path.trim().replace(TRAILING_SEPARATORS, '');
  return trimmed.slice(trimmed.lastIndexOf('/') + 1) || trimmed;
}

export type AddWorkspaceActions = Required<
  Pick<NativeTemplateSessionsActions, 'addWorkspace' | 'searchDirectories' | 'listDirectory'>
> &
  Pick<NativeTemplateSessionsActions, 'discoverWorkspaces' | 'addDeclaredWorkspaces'>;

/** The cockpit's folder browser, in place: up, into a child, or use the current folder. */
function FolderBrowser({
  start,
  listDirectory,
  onSelect,
}: {
  start?: string;
  listDirectory: AddWorkspaceActions['listDirectory'];
  onSelect: (path: string) => void;
}) {
  const t = useT();
  const [target, setTarget] = useState(start);
  const [listing, setListing] = useState<WebTemplateRailDirectoryListing | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let stale = false;
    void listDirectory(target).then((result) => {
      if (stale) return;
      if ('error' in result) setError(result.error);
      else {
        setError('');
        setListing(result);
      }
    });
    return () => {
      stale = true;
    };
  }, [target, listDirectory]);
  const parent = listing?.parent;
  return (
    <View style={styles.list}>
      <View style={styles.browserHead}>
        <Text style={styles.path} numberOfLines={1} ellipsizeMode="head">
          {listing?.path ?? t('nativeDashboard.addWorkspace.loading', 'Loading…')}
        </Text>
        <Button size="sm" disabled={listing === null} onPress={() => listing !== null && onSelect(listing.path)}>
          {t('nativeDashboard.addWorkspace.useFolder', 'Use this folder')}
        </Button>
      </View>
      {error ? (
        <Text style={[styles.error, styles.inset]} accessibilityRole="alert">
          {error}
        </Text>
      ) : null}
      {parent === undefined ? null : (
        <ListRow
          title={t('nativeDashboard.addWorkspace.parentFolder', 'Parent folder')}
          disclosure={false}
          onPress={() => setTarget(parent)}
          style={styles.divider}
        />
      )}
      {listing?.directories.length === 0 ? (
        <Text style={[styles.meta, styles.inset]}>
          {t('nativeDashboard.addWorkspace.noFolders', 'No folders here')}
        </Text>
      ) : null}
      {listing?.directories.map((directory) => (
        <ListRow
          key={directory}
          title={folderName(directory)}
          leading={<FolderIcon size={16} color="dim" />}
          onPress={() => setTarget(directory)}
          style={styles.divider}
        />
      ))}
    </View>
  );
}

export interface AdmissionRow {
  name: string;
  instructions?: string;
  workspaceId?: string;
  checked: boolean;
  error?: string;
}

/** The approved native composition, shared by the real sheet and deterministic stories. */
export function AddWorkspaceView({
  open,
  path,
  name,
  instructions,
  rows,
  discovering,
  error,
  busy,
  manual,
  canSubmit,
  onPathChange,
  onNameChange,
  onInstructionsChange,
  onBrowse,
  onToggle,
  onSubmit,
  onClose,
  folderContent,
}: {
  open: boolean;
  path: string;
  name: string;
  instructions: string;
  rows: readonly AdmissionRow[];
  discovering: boolean;
  error: string;
  busy: boolean;
  manual: boolean;
  canSubmit: boolean;
  onPathChange: (path: string) => void;
  onNameChange: (name: string) => void;
  onInstructionsChange: (instructions: string) => void;
  onBrowse: () => void;
  onToggle: (name: string) => void;
  onSubmit: () => void;
  onClose: () => void;
  folderContent?: ReactNode;
}) {
  const t = useT();
  const count = rows.filter((row) => row.checked && !row.workspaceId).length;
  const retry = rows.some((row) => row.error);
  return (
    <Sheet open={open} onOpenChange={(next) => !next && !busy && onClose()}>
      <SheetContent>
        <SheetHeader>
          <SheetTitle>{t('nativeDashboard.addWorkspace.title', 'Add workspace')}</SheetTitle>
        </SheetHeader>
        <SheetBody style={styles.body}>
          <View style={styles.field}>
            <Label>{t('nativeDashboard.addWorkspace.folder', 'Folder')}</Label>
            <View style={styles.pathRow}>
              <Input
                value={path}
                onChangeText={onPathChange}
                disabled={busy}
                // no-untranslated-jsx: ignore - Example filesystem path
                placeholder="~/workspace/my-project"
                autoCapitalize="none"
                autoCorrect={false}
                accessibilityLabel={t('nativeDashboard.addWorkspace.folderLabel', 'Workspace folder')}
                style={styles.admissionPathInput}
              />
              <Button variant="outline" disabled={busy} onPress={onBrowse}>
                {t('nativeDashboard.addWorkspace.browse', 'Browse')}
              </Button>
            </View>
          </View>
          {folderContent}
          {discovering ? (
            <View style={styles.pathRow}>
              <Spinner label={t('nativeDashboard.addWorkspace.reading', 'Reading workspace declarations')} />
              <Text style={styles.meta}>
                {t('nativeDashboard.addWorkspace.readingProgress', 'Reading workspace declarations…')}
              </Text>
            </View>
          ) : null}
          {error ? (
            <Text accessibilityRole="alert" style={styles.error}>
              {error}
            </Text>
          ) : null}
          {rows.length > 0 ? (
            <View style={styles.field}>
              <Label>{t('nativeDashboard.addWorkspace.workspaces', 'Workspaces')}</Label>
              <Text style={styles.meta}>
                {t('nativeDashboard.addWorkspace.declared', 'Declared in .po/config.yaml. Choose which to add.')}
              </Text>
              {rows.map((entry) => {
                const added = entry.workspaceId !== undefined;
                return (
                  <View key={entry.name}>
                    <Pressable
                      accessibilityRole="checkbox"
                      accessibilityLabel={
                        added
                          ? t('nativeDashboard.addWorkspace.addedRow', '{name}, Added', { name: entry.name })
                          : entry.name
                      }
                      accessibilityHint={entry.instructions}
                      accessibilityState={{ checked: entry.checked, disabled: added || busy }}
                      disabled={added || busy}
                      onPress={() => onToggle(entry.name)}
                    >
                      <ListRow
                        title={entry.name}
                        disclosure={false}
                        description={
                          <Text numberOfLines={1} style={styles.meta}>
                            {entry.instructions}
                          </Text>
                        }
                        leading={
                          entry.checked ? <CheckIcon size={18} color="green" /> : <View style={styles.unchecked} />
                        }
                        trailing={
                          added ? (
                            <Text style={styles.meta}>{t('nativeDashboard.addWorkspace.added', 'Added')}</Text>
                          ) : undefined
                        }
                        style={styles.admissionRow}
                      />
                    </Pressable>
                    {entry.error ? (
                      <Text accessibilityRole="alert" style={styles.error}>
                        {entry.error}
                      </Text>
                    ) : null}
                  </View>
                );
              })}
            </View>
          ) : null}
          {manual ? (
            <>
              <View style={styles.field}>
                <Label>{t('nativeDashboard.addWorkspace.name', 'Name')}</Label>
                <Input
                  value={name}
                  onChangeText={onNameChange}
                  disabled={busy}
                  // no-untranslated-jsx: ignore - Example folder name
                  placeholder="my-project"
                  autoCapitalize="none"
                  autoCorrect={false}
                  accessibilityLabel={t('nativeDashboard.addWorkspace.nameLabel', 'Workspace name')}
                />
              </View>
              <View style={styles.field}>
                <Label>{t('nativeDashboard.addWorkspace.instructions', 'Instructions (optional)')}</Label>
                <Textarea
                  rows={3}
                  value={instructions}
                  onChangeText={onInstructionsChange}
                  disabled={busy}
                  accessibilityLabel={t('nativeDashboard.addWorkspace.instructionsLabel', 'Workspace instructions')}
                />
                <Text style={styles.meta}>
                  {t('nativeDashboard.addWorkspace.instructionsHint', 'For main sessions in this workspace.')}
                </Text>
              </View>
              {path.trim() === '' && name.trim() !== '' ? (
                <Text style={styles.meta}>
                  {richText(t('nativeDashboard.addWorkspace.creates', 'Creates {path}'), {
                    // no-untranslated-jsx: ignore - Filesystem path prefix
                    path: <Text style={styles.mono}>~/.po/workspace/{name.trim()}</Text>,
                  })}
                </Text>
              ) : null}
            </>
          ) : null}
          <Button
            variant="primary"
            size="lg"
            disabled={!canSubmit}
            loading={busy}
            loadingLabel={t('nativeDashboard.addWorkspace.adding', 'Adding')}
            onPress={onSubmit}
          >
            {rows.length > 0
              ? retry
                ? count === 1
                  ? t('nativeDashboard.addWorkspace.retryOne', 'Retry {count} workspace', { count })
                  : t('nativeDashboard.addWorkspace.retryMany', 'Retry {count} workspaces', { count })
                : count === 1
                  ? t('nativeDashboard.addWorkspace.addOne', 'Add {count} workspace', { count })
                  : t('nativeDashboard.addWorkspace.addMany', 'Add {count} workspaces', { count })
              : t('nativeDashboard.addWorkspace.title', 'Add workspace')}
          </Button>
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}

/** Discovery is optional so fetched templates still work with older phone providers. */
export function AddWorkspaceSheet({
  open,
  actions,
  onClose,
}: {
  open: boolean;
  actions: AddWorkspaceActions;
  onClose: () => void;
}) {
  const t = useT();
  const [name, setName] = useState('');
  const [nameEdited, setNameEdited] = useState(false);
  const [path, setPath] = useState('');
  const [instructions, setInstructions] = useState('');
  const active = useSurfaceActivity() && open;
  const [discoveryRevision, setDiscoveryRevision] = useState(0);
  const [browsing, setBrowsing] = useState(false);
  const [suggestions, setSuggestions] = useState<readonly string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [discovery, setDiscovery] = useState<{ path: string; root: string; rows: AdmissionRow[]; error: string }>();
  const { searchDirectories, discoverWorkspaces, addDeclaredWorkspaces } = actions;
  const supportsDiscovery = discoverWorkspaces !== undefined && addDeclaredWorkspaces !== undefined;
  const shownName = nameEdited ? name : folderName(path);
  const trimmedPath = path.trim().replace(TRAILING_SEPARATORS, '') || (path.trim() === '' ? '' : '/');
  const current = discovery?.path === trimmedPath ? discovery : undefined;
  const discovering = supportsDiscovery && trimmedPath !== '' && current === undefined;
  const rows = current?.rows ?? [];
  const manual = !discovering && !current?.error && rows.length === 0;
  const canSubmit =
    !busy &&
    !discovering &&
    !current?.error &&
    (rows.length > 0
      ? rows.some((row) => row.checked && !row.workspaceId)
      : trimmedPath !== '' || shownName.trim() !== '');

  useEffect(() => {
    if (!active || !supportsDiscovery || trimmedPath === '' || discoverWorkspaces === undefined) return;
    let stale = false;
    const timer = setTimeout(() => {
      void discoverWorkspaces(trimmedPath).then(
        (result) => {
          if (stale) return;
          setDiscovery({
            path: trimmedPath,
            root: 'root' in result ? result.root : trimmedPath,
            rows: 'declarations' in result ? result.declarations.map((row) => ({ ...row, checked: true })) : [],
            error: 'error' in result ? result.error : '',
          });
        },
        () => {
          if (!stale)
            setDiscovery({
              path: trimmedPath,
              root: trimmedPath,
              rows: [],
              error: t(
                'nativeDashboard.addWorkspace.discoveryFailed',
                'Could not read workspace declarations. Choose the folder again to retry.',
              ),
            });
        },
      );
    }, SUGGESTION_DEBOUNCE_MS);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [active, trimmedPath, supportsDiscovery, discoverWorkspaces, discoveryRevision]);

  useEffect(() => {
    if (!active || path.trim() === '') return;
    let stale = false;
    const timer = setTimeout(async () => {
      const found = await searchDirectories(path.trim());
      if (!stale) setSuggestions(found.filter((directory) => directory !== path.trim()));
    }, SUGGESTION_DEBOUNCE_MS);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [active, path, searchDirectories]);

  const changePath = (next: string) => {
    setPath(next);
    setDiscovery(undefined);
    setSuggestions([]);
    setError('');
    setDiscoveryRevision((revision) => revision + 1);
  };
  const finish = () => {
    setName('');
    setNameEdited(false);
    setPath('');
    setInstructions('');
    setBrowsing(false);
    setSuggestions([]);
    setError('');
    setDiscovery(undefined);
    onClose();
  };
  const submit = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setError('');
    try {
      if (rows.length > 0 && addDeclaredWorkspaces !== undefined && current !== undefined) {
        const selected = rows.filter((row) => row.checked && !row.workspaceId);
        const { results } = await addDeclaredWorkspaces({ path: current.root, names: selected.map((row) => row.name) });
        const updated = rows.map((row) => {
          if (!selected.includes(row)) return row;
          const result = results.find((entry) => entry.name === row.name);
          return {
            ...row,
            workspaceId: result?.workspaceId,
            error:
              result?.error ??
              (result?.workspaceId
                ? undefined
                : t('nativeDashboard.addWorkspace.addOneFailed', 'Could not add this workspace. Try again.')),
          };
        });
        setDiscovery({ ...current, rows: updated });
        if (updated.some((row) => row.checked && !row.workspaceId)) return;
      } else {
        const result = await actions.addWorkspace({
          name: shownName.trim(),
          ...(trimmedPath === '' ? {} : { path: trimmedPath }),
          ...(instructions === '' ? {} : { instructions }),
        });
        if (result !== undefined) {
          setError(result.error);
          return;
        }
      }
      finish();
    } catch {
      setError(t('nativeDashboard.addWorkspace.addFailed', 'Could not add the workspace. Try again.'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <AddWorkspaceView
      open={open}
      path={path}
      name={shownName}
      instructions={instructions}
      rows={rows}
      discovering={discovering}
      error={current?.error || error}
      busy={busy}
      manual={manual}
      canSubmit={canSubmit}
      onPathChange={changePath}
      onNameChange={(next) => {
        setNameEdited(true);
        setName(next);
      }}
      onInstructionsChange={setInstructions}
      onBrowse={() => setBrowsing((value) => !value)}
      onToggle={(name) =>
        current &&
        setDiscovery({
          ...current,
          rows: rows.map((row) => (row.name === name && !row.workspaceId ? { ...row, checked: !row.checked } : row)),
        })
      }
      onSubmit={() => void submit()}
      onClose={finish}
      folderContent={
        busy ? null : browsing ? (
          <FolderBrowser
            {...(trimmedPath.startsWith('/') ? { start: trimmedPath } : {})}
            listDirectory={actions.listDirectory}
            onSelect={(selected) => {
              changePath(selected);
              setBrowsing(false);
            }}
          />
        ) : suggestions.length > 0 ? (
          <View style={styles.list} accessibilityLabel={t('nativeDashboard.addWorkspace.matching', 'Matching folders')}>
            {suggestions.map((directory, index) => (
              <ListRow
                key={directory}
                title={
                  <Text style={styles.path} numberOfLines={1} ellipsizeMode="head">
                    {directory}
                  </Text>
                }
                disclosure={false}
                onPress={() => changePath(`${directory}/`)}
                style={index > 0 && styles.divider}
              />
            ))}
          </View>
        ) : null
      }
    />
  );
}
const styles = StyleSheet.create((theme) => {
  const sans = fontOf(theme.fontFamily.sans);
  const text = (size: 'sm' | 'base', color: string) => ({
    fontFamily: sans,
    fontSize: theme.fontSize[size],
    lineHeight: theme.lineHeight[size],
    color,
  });
  return {
    body: { gap: theme.spacing(3) },
    list: {
      borderRadius: theme.borderRadius.lg,
      borderWidth: 1,
      borderColor: theme.colors['border-soft'],
      overflow: 'hidden',
    },
    item: {
      minHeight: 48,
      justifyContent: 'center',
      gap: 2,
      paddingHorizontal: theme.spacing(4),
      paddingVertical: theme.spacing(2.5),
    },
    divider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors['border-soft'] },
    field: { gap: theme.spacing(1.5) },
    pathRow: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
    pathInput: { flex: 1, minWidth: 0 },
    admissionPathInput: { flex: 1, minWidth: 0, fontFamily: fontOf(theme.fontFamily.mono) },
    admissionRow: {
      minHeight: 44,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: theme.colors['border-soft'],
    },
    unchecked: { width: 18, height: 18, borderWidth: 1, borderColor: theme.colors.dim },
    browserHead: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(2),
      paddingHorizontal: theme.spacing(4),
      paddingVertical: theme.spacing(2),
    },
    path: { ...text('sm', theme.colors.dim), fontFamily: fontOf(theme.fontFamily.mono), flexShrink: 1, flexGrow: 1 },
    inset: { paddingHorizontal: theme.spacing(4), paddingBottom: theme.spacing(2) },
    rowEdit: { gap: theme.spacing(2), paddingHorizontal: theme.spacing(4), paddingVertical: theme.spacing(3) },
    rowActions: { flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', gap: theme.spacing(1) },
    headerText: { flex: 1, minWidth: 0, gap: theme.spacing(0.5) },
    sheetFooter: { justifyContent: 'flex-end', gap: theme.spacing(2) },
    touchButton: { minHeight: 44 },
    selectedStrip: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing(1.5) },
    selectedChip: { maxWidth: '100%', paddingVertical: 0, paddingRight: 0 },
    selectedChipLabel: { ...text('sm', theme.colors.text), flexShrink: 1 },
    chipRemove: {
      minWidth: 44,
      minHeight: 44,
      alignItems: 'center',
      justifyContent: 'center',
    },
    manageRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: theme.spacing(2),
      paddingHorizontal: theme.spacing(4),
      paddingVertical: theme.spacing(2.5),
    },
    manageInfo: { flex: 1, minWidth: 120, gap: 2 },
    bannerActions: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: theme.spacing(2) },
    conflictDiff: { gap: theme.spacing(1) },
    warningBanner: {
      gap: theme.spacing(2),
      borderRadius: theme.borderRadius.md,
      borderWidth: 1,
      borderColor: theme.colors['edge-yellow'],
      backgroundColor: theme.colors['tint-yellow'],
      paddingHorizontal: theme.spacing(3),
      paddingVertical: theme.spacing(2.5),
    },
    warningText: { ...text('sm', theme.colors.yellow), lineHeight: theme.lineHeightRelaxed.sm },
    errorBanner: {
      gap: theme.spacing(2),
      borderRadius: theme.borderRadius.md,
      borderWidth: 1,
      borderColor: theme.colors['edge-red'],
      backgroundColor: theme.colors['tint-red'],
      paddingHorizontal: theme.spacing(3),
      paddingVertical: theme.spacing(2.5),
    },
    statusBanner: {
      gap: theme.spacing(2),
      borderRadius: theme.borderRadius.md,
      borderWidth: 1,
      borderColor: theme.colors['edge-green'],
      backgroundColor: theme.colors['tint-green'],
      paddingHorizontal: theme.spacing(3),
      paddingVertical: theme.spacing(2.5),
    },
    statusText: { ...text('sm', theme.colors.green), lineHeight: theme.lineHeightRelaxed.sm },
    check: { width: 16, alignItems: 'center' },
    create: (enabled: boolean) => text('base', enabled ? theme.colors.hi : theme.colors.faint),
    pressed: { backgroundColor: theme.colors['tint-green'] },
    itemLabel: (danger: boolean, disabled: boolean) => ({
      ...text('base', disabled ? theme.colors.faint : danger ? theme.colors.red : theme.colors.hi),
      fontWeight: theme.fontWeight.medium,
    }),
    meta: text('sm', theme.colors.dim),
    text: { ...text('base', theme.colors.text), lineHeight: theme.lineHeightRelaxed.base },
    strong: { fontWeight: theme.fontWeight.semibold, color: theme.colors.hi },
    mono: { fontFamily: fontOf(theme.fontFamily.mono), color: theme.colors.hi },
    error: { ...text('sm', theme.colors.red), lineHeight: theme.lineHeightRelaxed.sm },
  };
});
