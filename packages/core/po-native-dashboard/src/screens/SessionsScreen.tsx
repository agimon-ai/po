import type {
  RailWork,
  RailWorkEntry,
  RailWorkState,
  NativeSessionView,
  NativeTemplateSessionsActions,
  NativeTemplateSessionsProps,
  WebTemplateRailPendingSetup,
  WebTemplateRailSession,
  WebTemplateRailVoicePresence,
  WebTemplateRailWorkspace,
} from '@agimon-ai/po-core/native';
import { railWork, railWorkState, t as translate, useT } from '@agimon-ai/po-core/native';
import {
  ActivityIcon,
  SparklesIcon,
  WorkflowIcon,
  AlertIcon,
  Badge,
  Dot,
  type DotTone,
  BranchIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ComputerRow,
  CountBadge,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  EmptyState,
  FolderIcon,
  fontOf,
  ForkIcon,
  KebabIcon,
  HostTag,
  InfoStrip,
  ListRow,
  LockIcon,
  type LiveDurationReading,
  MessageIcon,
  SectionLabel,
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetBody,
  LiveDuration,
  MonitorIcon,
  PlusIcon,
  SlidersIcon,
  Spinner,
  UsersIcon,
} from '@agimon-ai/po-native-components';
import {
  groupRailSessions,
  railSummaries,
  useRailAudience,
  buildPinnedRailSessions,
  personaInitials,
} from '@agimon-ai/po-web-dashboard/core';
import { useStore } from '@tanstack/react-store';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AccessibilityInfo, Image, Pressable, SectionList, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import {
  AddWorkspaceSheet,
  SessionGroupsSheet,
  SessionMenuSheet,
  SetupMenuSheet,
  WorkspaceMenuSheet,
} from '../components/SessionMenus';
import { sessionTimeline as timelineOf } from '../components/sessionTimeline';

const NO_HOSTS: NonNullable<NativeTemplateSessionsProps['hostPresentation']>['hosts'] = [];
const MINUTE_MS = 60_000;
type Translate = ReturnType<typeof useT>;
const viewsOf = (t: Translate) =>
  [
    {
      value: 'workspaces',
      title: t('nativeDashboard.sessions.view.workspaces', 'Workspaces'),
      description: t('nativeDashboard.sessions.view.workspacesHint', 'Sessions grouped by workspace'),
      Icon: FolderIcon,
    },
    {
      value: 'sessions',
      title: t('nativeDashboard.sessions.view.sessions', 'Sessions'),
      description: t('nativeDashboard.sessions.view.sessionsHint', 'Needs you first, then latest change'),
      Icon: MessageIcon,
    },
  ] as const;

/** The card's accessible name: the session, and how many asks wait on it. */
function openLabel(t: Translate, name: string, waiting: number): string {
  return waiting > 0
    ? t('nativeDashboard.sessions.openWaiting', 'Open {name}, {count} waiting for you', { name, count: waiting })
    : t('nativeDashboard.sessions.open', 'Open {name}', { name });
}

type StatusTone = 'failed' | 'paused' | 'running' | 'quiet';

/** How long ago a session last moved: "<1m", "12m", "3h", "2d". */
export function ageText(since: number, now: number): LiveDurationReading {
  // Plain `t`: the live clock calls this outside render, every minute.
  const t = translate;
  const elapsed = Math.max(0, now - since);
  const minutes = Math.floor(elapsed / MINUTE_MS);
  const text =
    minutes < 1
      ? t('nativeDashboard.sessions.age.now', '<1m')
      : minutes < 60
        ? t('nativeDashboard.sessions.age.minutes', '{count}m', { count: minutes })
        : minutes < 1440
          ? t('nativeDashboard.sessions.age.hours', '{count}h', { count: Math.floor(minutes / 60) })
          : t('nativeDashboard.sessions.age.days', '{count}d', { count: Math.floor(minutes / 1440) });
  return { text, nextMs: MINUTE_MS - (elapsed % MINUTE_MS) };
}

/** `waiting` marks the Elegant rail's rose age; absent keeps the cockpit card's dim one. */
function SessionAge({ since, waiting }: { since: number; waiting?: boolean }) {
  const clock = useCallback((now: number) => ageText(since, now), [since]);
  return <LiveDuration clock={clock} style={waiting === undefined ? styles.age : styles.quietAge(waiting)} />;
}

/** The same reading of the status line as the cockpit card. */
function statusTone(
  status: string,
  running: boolean | undefined,
  explicitTone?: WebTemplateRailSession['statusTone'],
): StatusTone {
  if (explicitTone === 'failed' || status.startsWith('failed') || status.includes(' failed')) return 'failed';
  if (explicitTone === 'paused') return 'paused';
  // ponytail: the status fallback only covers older hosts and previews without `running`.
  if (running ?? status.startsWith('running')) return 'running';
  return 'quiet';
}

/** A branch and its dirty mark, on a card or once under a workspace header. */
function BranchText({ git }: { git: NonNullable<WebTemplateRailSession['git']> }) {
  const t = useT();
  return (
    <>
      <BranchIcon size={13} color="dim" />
      <Text style={styles.branch} numberOfLines={1}>
        {git.branch}
      </Text>
      {git.dirty ? <Text style={styles.modified}>{t('nativeDashboard.sessions.modified', 'modified')}</Text> : null}
    </>
  );
}

type Work = RailWork<WebTemplateRailSession>;

/** Job names often end in a run UUID; its first block tells them apart. */
const jobName = (name: string, t: Translate) =>
  (name || t('nativeDashboard.sessionMenus.untitled', 'Untitled')).replace(
    /([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu,
    '$1',
  );

function SessionRoleIcon({ session }: { session: WebTemplateRailSession }) {
  if (session.coordinator) return <WorkflowIcon size={14} color="green" />;
  return session.assistant ? <SparklesIcon size={14} color="violet" /> : null;
}

function sessionHint(t: Translate, session: WebTemplateRailSession, stale?: boolean) {
  const role = session.coordinator
    ? t('nativeDashboard.sessions.coordinatorBadge', 'Coordinator')
    : session.assistant
      ? t('nativeDashboard.sessions.assistantBadge', 'Assistant')
      : undefined;
  return (
    [
      role,
      session.dormant ? t('nativeDashboard.sessions.wakeHint', 'Open to wake') : undefined,
      stale ? t('nativeDashboard.sessions.lastKnownHint', 'Last known') : undefined,
    ]
      .filter(Boolean)
      .join(', ') || undefined
  );
}

/** What a line's work is doing, at the end of its name. */
function WorkStatus({ session }: { session: WebTemplateRailSession }) {
  const t = useT();
  const state = railWorkState(session);
  const style = [styles.workStatus, styles.quietStatus(state)];
  const words: Partial<Record<RailWorkState, string>> = {
    waiting: t('nativeDashboard.sessions.workWaitingForYou', 'Waiting for you'),
    failed: t('nativeDashboard.sessions.workFailed', 'Failed'),
    paused: t('nativeDashboard.sessions.workPaused', 'Paused'),
    running: t('nativeDashboard.sessions.workRunning', 'Running'),
  };
  const word = words[state];
  if (session.clock && (state === 'running' || state === 'quiet'))
    return <LiveDuration style={style} label={word ?? session.clock.label} since={session.clock.since} />;
  return (
    <Text style={style} numberOfLines={1}>
      {word ?? session.status}
    </Text>
  );
}

/** One line of a session's work: a workflow, a sub session, or a job a workflow spawned. */
function WorkRow({
  session,
  status,
  name,
  kind,
  detail,
  stale,
  inert,
  onOpen,
  onMenu,
}: {
  /** The session the row opens. */
  session: WebTemplateRailSession;
  /** The session whose state the row shows. */
  status: WebTemplateRailSession;
  name: string;
  /** Absent for a spawned job, which the connector marks instead of an icon. */
  kind?: RailWorkEntry<WebTemplateRailSession>['kind'];
  detail?: string;
  stale: boolean;
  inert: boolean;
  onOpen: (id: string) => void;
  /** Absent for a run with no session of its own. */
  onMenu?: (session: WebTemplateRailSession) => void;
}) {
  const t = useT();
  const label = jobName(name, t);
  const waiting = railWorkState(status) === 'waiting' ? Math.max(1, status.waitingCount ?? 1) : 0;
  const Icon = kind === 'workflow' ? WorkflowIcon : ForkIcon;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={openLabel(t, label, waiting)}
      accessibilityHint={stale ? t('nativeDashboard.sessions.lastKnownHint', 'Last known') : undefined}
      disabled={inert}
      accessibilityState={{ disabled: inert }}
      onPress={() => onOpen(session.id)}
      style={({ pressed }) => [
        styles.job,
        (pressed || (!stale && session.active && onMenu !== undefined)) && styles.cardPressed,
        inert && styles.cardInert,
      ]}
    >
      {kind === undefined ? null : <Icon size={16} color={railWorkState(status) === 'running' ? 'green' : 'dim'} />}
      <View style={styles.workText}>
        <View style={styles.workLine}>
          <Text style={[styles.name, styles.workName, kind !== 'workflow' && styles.quietNestedName]} numberOfLines={1}>
            {label}
          </Text>
          <WorkStatus session={status} />
        </View>
        {detail ? (
          <Text style={styles.jobsSummary} numberOfLines={1}>
            {detail}
          </Text>
        ) : null}
      </View>
      {stale || !onMenu ? null : (
        <IconButton
          label={t('nativeDashboard.sessions.actions', '{name} actions', { name: label })}
          onPress={() => onMenu(session)}
        >
          <KebabIcon size={16} color="dim" />
        </IconButton>
      )}
    </Pressable>
  );
}

/**
 * The workflows and sub sessions of one session: a single toggle that counts them, then one list, as on web.
 * Only the toggle opens or closes it; a line that waits or fails is counted on the closed toggle, never revealed.
 */
function SessionWork({
  name,
  work,
  open,
  quiet,
  stale,
  inert,
  onToggle,
  onOpen,
  onMenu,
}: {
  name: string;
  work: Work;
  open: boolean;
  quiet: boolean;
  stale: (id: string) => boolean;
  inert: (id: string) => boolean;
  onToggle: () => void;
  onOpen: (id: string) => void;
  onMenu: (session: WebTemplateRailSession) => void;
}) {
  const t = useT();
  const { workflows, subSessions, waiting, failed, running } = work;
  const count = [
    workflows === 0
      ? ''
      : workflows === 1
        ? t('nativeDashboard.sessions.workflowOne', '{count} workflow', { count: workflows })
        : t('nativeDashboard.sessions.workflowMany', '{count} workflows', { count: workflows }),
    subSessions === 0
      ? ''
      : subSessions === 1
        ? t('nativeDashboard.sessions.subSessionOne', '{count} sub session', { count: subSessions })
        : t('nativeDashboard.sessions.subSessionMany', '{count} sub sessions', { count: subSessions }),
  ]
    .filter(Boolean)
    .join(' · ');
  const states = [
    {
      state: 'waiting' as const,
      count: waiting,
      label: t('nativeDashboard.sessions.waiting', '{count} waiting', { count: waiting }),
    },
    {
      state: 'failed' as const,
      count: failed,
      label: t('nativeDashboard.sessions.failed', '{count} failed', { count: failed }),
    },
    {
      state: 'running' as const,
      count: running,
      label: t('nativeDashboard.sessions.running', '{count} running', { count: running }),
    },
  ].filter((entry) => !open && entry.count > 0);
  const summary = [count, ...states.map(({ label }) => label)].join(', ');
  const row = { onOpen };
  return (
    <View style={styles.work(quiet)}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={
          open
            ? t('nativeDashboard.sessions.hideWork', 'Hide work of {name}: {summary}', { name, summary })
            : t('nativeDashboard.sessions.showWork', 'Show work of {name}: {summary}', { name, summary })
        }
        accessibilityState={{ expanded: open }}
        onPress={onToggle}
        style={({ pressed }) => [styles.jobsToggle, pressed && styles.cardPressed]}
      >
        {open ? <ChevronDownIcon size={16} color="dim" /> : <ChevronRightIcon size={16} color="dim" />}
        <Text style={[styles.jobsSummary, work.active && !open && styles.workActive]}>{count}</Text>
        {states.map(({ state, label }) => (
          <Text key={state} style={styles.quietStatus(state)}>
            · {label}
          </Text>
        ))}
      </Pressable>
      {open
        ? work.entries.map((entry) => (
            <View key={entry.key} style={entry.within && styles.workWithin}>
              <WorkRow
                {...row}
                session={entry.session}
                status={entry.status}
                name={entry.name}
                kind={entry.kind}
                {...(entry.run ? {} : { onMenu })}
                {...(entry.current === undefined ? {} : { detail: entry.current })}
                stale={stale(entry.session.id)}
                inert={inert(entry.session.id)}
              />
              {entry.children.map((child, index) => (
                <View key={child.key} style={styles.workChild}>
                  <View style={styles.workElbow} />
                  {index < entry.children.length - 1 ? <View style={styles.workRail} /> : null}
                  <WorkRow
                    {...row}
                    session={child.session}
                    status={child.session}
                    name={child.name}
                    onMenu={onMenu}
                    stale={stale(child.session.id)}
                    inert={inert(child.session.id)}
                  />
                </View>
              ))}
            </View>
          ))
        : null}
    </View>
  );
}

/** A 44 point icon target, as the cockpit's ghost icon buttons. */
function IconButton({
  label,
  onPress,
  children,
  disabled = false,
}: {
  label: string;
  onPress: () => void;
  children: ReactNode;
  disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      hitSlop={6}
      onPress={onPress}
      style={({ pressed }) => [styles.iconButton, pressed && styles.iconPressed]}
    >
      {children}
    </Pressable>
  );
}

function voicePresenceLabel(t: ReturnType<typeof useT>, presence: WebTemplateRailVoicePresence): string {
  if (presence.mode === 'live') {
    if (presence.state === 'muted') return t('nativeDashboard.sessions.voiceLiveMuted', 'Live · Muted');
    if (presence.state === 'connecting') return t('nativeDashboard.sessions.voiceLiveConnecting', 'Live · Connecting');
    return t('nativeDashboard.sessions.voiceLive', 'Live');
  }
  if (presence.state === 'muted') return t('nativeDashboard.sessions.voiceDailyMuted', 'Daily Work · Muted');
  if (presence.state === 'connecting')
    return t('nativeDashboard.sessions.voiceDailyConnecting', 'Daily Work · Connecting');
  return t('nativeDashboard.sessions.voiceDaily', 'Daily Work');
}

function VoicePresenceChip({ presence }: { presence: WebTemplateRailVoicePresence }) {
  const t = useT();
  const dotTone: DotTone =
    presence.state === 'muted'
      ? 'muted'
      : presence.state === 'connecting' || presence.mode === 'daily'
        ? 'yellow'
        : 'green';
  const badgeTone = dotTone === 'green' ? 'green' : dotTone === 'yellow' ? 'yellow' : 'neutral';
  const label = voicePresenceLabel(t, presence);
  return (
    <Badge size="xs" tone={badgeTone}>
      <View style={styles.voiceChip} accessibilityLabel={label}>
        <Dot tone={dotTone} size="xs" pulse={presence.mode === 'live' && presence.state === 'active'} />
        <Text style={styles.voiceLabel}>{label}</Text>
      </View>
    </Badge>
  );
}

function SessionCard({
  session,
  onOpen,
  onMenu,
  onSetupMenu,
  hostLabel,
  scope,
  stale = false,
  inert = false,
  flat = false,
  workspaceName = session.coordinator ? scope : undefined,
  age,
  showBranch = true,
}: {
  session: WebTemplateRailSession;
  hostLabel?: string;
  scope?: string;
  stale?: boolean;
  inert?: boolean;
  /** In the Sessions view a child sits in time order, not under its parent, so it loses the indent. */
  flat?: boolean;
  /** Opens the branch line, since the Sessions view has no workspace headings. */
  workspaceName?: string;
  /** Epoch ms of the last change, shown as an ageing "12m" beside the name. */
  age?: number;
  /** The quiet row's: false when the list has one persona, so its name would repeat on every row. */
  showPersona?: boolean;
  /** False when the workspace header above already shows this card's branch. */
  showBranch?: boolean;
  onOpen: (id: string) => void;
  onMenu: (session: WebTemplateRailSession) => void;
  /** Absent when the phone app cannot remove a setup, so the panel shows no menu. */
  onSetupMenu?: (setup: WebTemplateRailPendingSetup) => void;
}) {
  const t = useT();
  const tone = stale ? 'quiet' : statusTone(session.status, session.running, session.statusTone);
  const git = showBranch ? session.git : undefined;
  const audience = useRailAudience(session.id);
  const name = session.name || t('nativeDashboard.sessionMenus.untitled', 'Untitled');
  const who = session.identity;
  const title = who?.name ?? name;
  const markColor = session.active ? 'green' : 'faint';
  // A host without the count still marks a waiting card as one.
  const waiting = stale ? 0 : (session.waitingCount ?? (session.awaitingInput ? 1 : 0));
  // A broken avatar URL falls back to the initials instead of an empty circle.
  const [failedAvatar, setFailedAvatar] = useState<string>();
  const avatarUrl = session.profile?.avatarUrl?.trim() || undefined;
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={[
          openLabel(t, title, waiting),
          who?.role,
          !stale && audience,
          !stale && session.voicePresence ? voicePresenceLabel(t, session.voicePresence) : undefined,
        ]
          .filter(Boolean)
          .join(', ')}
        accessibilityHint={sessionHint(t, session, stale)}
        disabled={inert}
        accessibilityState={{ disabled: inert }}
        onPress={() => onOpen(session.id)}
        style={({ pressed }) => [
          styles.card,
          session.nested && !flat && styles.nested,
          pressed && styles.cardPressed,
          !stale && session.active && styles.cardActive,
          inert && styles.cardInert,
        ]}
      >
        <View style={styles.cardHead}>
          <View style={styles.cardText}>
            <View style={styles.nameRow}>
              {/* The cockpit card's provenance mark: a workflow pulse, or a fork for any other child. */}
              {session.nested && session.provenance === 'workflow-session' ? (
                <ActivityIcon
                  size={13}
                  color={markColor}
                  accessibilityLabel={t('nativeDashboard.sessions.workflowSession', 'workflow session')}
                />
              ) : session.nested && session.provenance ? (
                <ForkIcon
                  size={13}
                  color={markColor}
                  accessibilityLabel={
                    session.provenance === 'worktree'
                      ? t('nativeDashboard.sessions.worktree', 'automatic per-conversation worktree')
                      : session.provenance
                  }
                />
              ) : null}
              <Text style={styles.name} numberOfLines={2}>
                {title}
              </Text>
              <SessionRoleIcon session={session} />
              {/* The rose count of things waiting on the person follows the name. */}
              <CountBadge count={waiting} style={styles.nameBadge} />
              {/* A running clock already says how long, so a second time would repeat it. */}
              {age === undefined || (tone === 'running' && session.clock) ? null : <SessionAge since={age} />}
            </View>
            {who ? (
              <Text style={styles.quietAgent} numberOfLines={1}>
                {who.role}
              </Text>
            ) : null}
            {!stale && audience ? <Text style={styles.status('quiet')}>{audience}</Text> : null}
            {/* The avatar trails the detail lines, so every card keeps one text edge with or without it. */}
            <View style={styles.detailRow}>
              <View style={styles.statusRow}>
                {stale ? null : session.restarting ? (
                  <Spinner size="small" color="dim" label={t('nativeDashboard.sessions.restarting', 'Restarting')} />
                ) : tone === 'quiet' && session.backgroundJobs?.length ? (
                  <Dot tone="yellow" size="xs" />
                ) : tone === 'running' ? (
                  <Spinner size="small" color="yellow" />
                ) : tone === 'failed' ? (
                  <AlertIcon size={12} color="red" />
                ) : null}
                {!stale && session.clock ? (
                  <LiveDuration style={styles.status(tone)} label={session.clock.label} since={session.clock.since} />
                ) : (
                  <Text style={styles.status(tone)} numberOfLines={1}>
                    {stale ? t('nativeDashboard.sessions.lastKnown', 'Last known') : session.status}
                  </Text>
                )}
                {/* The branch closes the status line, so a card stays two lines tall. */}
                {git || workspaceName ? (
                  <View style={styles.branchRow}>
                    {workspaceName ? (
                      <Text style={styles.branch} numberOfLines={1}>
                        {workspaceName}
                      </Text>
                    ) : null}
                    {git ? <BranchText git={git} /> : null}
                  </View>
                ) : null}
              </View>
              {session.profile || session.assistant || session.coordinator ? (
                <View style={styles.avatar} accessibilityLabel={who?.name ?? (session.profile?.label || name)}>
                  {avatarUrl && avatarUrl !== failedAvatar ? (
                    <Image
                      source={{ uri: avatarUrl }}
                      style={styles.avatarImage}
                      onError={() => setFailedAvatar(avatarUrl)}
                    />
                  ) : (
                    <Text style={styles.initials}>
                      {who?.initials ||
                        session.profile?.initials?.trim() ||
                        personaInitials(session.profile?.label || session.profile?.name || name)}
                    </Text>
                  )}
                </View>
              ) : null}
            </View>
          </View>
          {!stale ? (
            <IconButton
              label={t('nativeDashboard.sessions.actions', '{name} actions', { name })}
              onPress={() => onMenu(session)}
            >
              <KebabIcon size={16} color="dim" />
            </IconButton>
          ) : null}
        </View>
        {hostLabel ? <HostTag label={hostLabel} /> : null}
        {!stale && session.voicePresence ? (
          <View style={styles.voiceRow}>
            <VoicePresenceChip presence={session.voicePresence} />
          </View>
        ) : null}
        {session.groups !== undefined && session.groups.length > 0 ? (
          <View style={styles.groupsRow} accessibilityLabel={t('nativeDashboard.sessions.groups', 'groups')}>
            <UsersIcon size={13} color="dim" />
            <View style={styles.groups}>
              {session.groups.map((group) => (
                <Badge key={group} tone="neutral" size="xs">
                  {group}
                </Badge>
              ))}
            </View>
          </View>
        ) : null}
        {session.error ? (
          <Text style={styles.error} numberOfLines={3}>
            {session.error}
          </Text>
        ) : null}
      </Pressable>
      {/* A pending reservation has no runtime, so it sits outside the card and never opens the session. */}
      {session.pendingSetups.map((setup) => (
        <View key={setup.id} style={styles.setup}>
          <View style={styles.setupHead}>
            <Text style={[styles.name, styles.setupName]} numberOfLines={1}>
              {setup.name}
            </Text>
            {!stale && onSetupMenu ? (
              <IconButton
                label={t('nativeDashboard.sessions.setupActions', '{name} setup actions', { name: setup.name })}
                onPress={() => onSetupMenu(setup)}
              >
                <KebabIcon size={16} color="dim" />
              </IconButton>
            ) : null}
          </View>
          <Text style={styles.setupStatus(setup.failed)}>{setup.status}</Text>
          {setup.recovery ? (
            <Text style={styles.recovery} accessibilityRole={setup.failed ? 'alert' : undefined}>
              {setup.recovery}
            </Text>
          ) : null}
        </View>
      ))}
    </>
  );
}

/** The Elegant rail's chat-list row: who is on it, what they last said, whether they need you. */
function QuietSessionCard({
  session,
  onOpen,
  onMenu,
  onSetupMenu,
  hostLabel,
  scope,
  stale = false,
  inert = false,
  flat = false,
  workspaceName = session.coordinator ? scope : undefined,
  age,
  showPersona = true,
  showBranch = true,
}: Parameters<typeof SessionCard>[0]) {
  const t = useT();
  const tone = stale ? 'quiet' : statusTone(session.status, session.running, session.statusTone);
  const git = showBranch ? session.git : undefined;
  const audience = useRailAudience(session.id, false);
  const name = session.name || t('nativeDashboard.sessionMenus.untitled', 'Untitled');
  const waiting = stale ? 0 : (session.waitingCount ?? (session.awaitingInput ? 1 : 0));
  const nested = session.nested && !flat;
  // Like a chat list, every top-level row says when it last moved.
  const since = age ?? (nested ? undefined : session.lastActivityAt);
  const who = session.identity;
  const title = who?.name ?? name;
  const agent = who?.role ?? session.profile?.label ?? 'Po';
  // Failure outranks waiting in the status text; the rose count badge still shows the ask.
  const statusLook = tone === 'failed' ? 'failed' : waiting > 0 ? 'waiting' : tone;
  // A broken avatar URL falls back to the initials instead of an empty circle.
  const [failedAvatar, setFailedAvatar] = useState<string>();
  const avatarUrl = session.profile?.avatarUrl?.trim() || undefined;
  const avatarLabel = who?.name ?? (session.profile?.label || name);
  const avatarInitials = who
    ? who.initials
    : session.profile
      ? session.profile.initials?.trim() || personaInitials(session.profile.label || session.profile.name)
      : personaInitials(name);
  const assistant = session.assistant || session.coordinator;
  const portrait =
    avatarUrl && avatarUrl !== failedAvatar ? (
      <Image source={{ uri: avatarUrl }} style={styles.avatarImage} onError={() => setFailedAvatar(avatarUrl)} />
    ) : (
      <Text style={[styles.initials, !assistant && styles.profileInitials]}>{avatarInitials}</Text>
    );
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={[
          openLabel(t, title, waiting),
          who?.role,
          !stale && audience,
          !stale && session.voicePresence ? voicePresenceLabel(t, session.voicePresence) : undefined,
        ]
          .filter(Boolean)
          .join(', ')}
        accessibilityHint={sessionHint(t, session, stale)}
        disabled={inert}
        accessibilityState={{ disabled: inert }}
        onPress={() => onOpen(session.id)}
        style={({ pressed }) => [
          styles.quietCard,
          nested && styles.quietNested,
          pressed && styles.cardPressed,
          !stale && session.active && styles.cardPressed,
          inert && styles.cardInert,
        ]}
      >
        <View
          style={[styles.quietAvatar, nested && styles.quietAvatarNested]}
          accessibilityLabel={assistant ? avatarLabel : name}
        >
          {assistant ? portrait : <Text style={styles.initials}>{personaInitials(name)}</Text>}
          {tone === 'running' ? (
            <View style={styles.presence('green')} />
          ) : !stale && tone === 'quiet' && session.backgroundJobs?.length ? (
            <View style={styles.presence('yellow')} />
          ) : null}
        </View>
        <View style={styles.cardText}>
          <View style={styles.nameRow}>
            {session.nested && session.provenance === 'workflow-session' ? (
              <ActivityIcon
                size={13}
                color="dim"
                accessibilityLabel={t('nativeDashboard.sessions.workflowSession', 'workflow session')}
              />
            ) : session.nested && session.provenance ? (
              <ForkIcon
                size={13}
                color="dim"
                accessibilityLabel={
                  session.provenance === 'worktree'
                    ? t('nativeDashboard.sessions.worktree', 'automatic per-conversation worktree')
                    : session.provenance
                }
              />
            ) : null}
            <View style={styles.quietName}>
              <Text style={[styles.name, nested && styles.quietNestedName]} numberOfLines={1}>
                {title}
              </Text>
            </View>
            {since === undefined || (tone === 'running' && session.clock) ? null : (
              <SessionAge since={since} waiting={waiting > 0} />
            )}
          </View>
          <View style={styles.nameRow}>
            <View style={styles.statusRow}>
              {showPersona || who ? (
                <View style={styles.profileLine}>
                  {!assistant && session.profile ? (
                    <View style={[styles.quietAvatar, styles.profilePortrait]}>{portrait}</View>
                  ) : null}
                  <Text style={styles.quietAgent} numberOfLines={1}>
                    {agent} ·
                  </Text>
                </View>
              ) : null}
              {!stale && session.clock ? (
                <LiveDuration
                  style={styles.quietStatus(statusLook)}
                  label={session.clock.label}
                  since={session.clock.since}
                />
              ) : (
                <Text style={styles.quietStatus(statusLook)} numberOfLines={session.active ? 2 : 1}>
                  {stale ? t('nativeDashboard.sessions.lastKnown', 'Last known') : session.status}
                </Text>
              )}
              {!stale && audience ? <Text style={styles.quietStatus('quiet')}>· {audience}</Text> : null}
            </View>
            <CountBadge count={waiting} style={styles.nameBadge} />
          </View>
          {git || workspaceName ? (
            <View style={styles.branchRow}>
              {workspaceName ? (
                <Text style={styles.branch} numberOfLines={1}>
                  {workspaceName}
                </Text>
              ) : null}
              {git ? <BranchText git={git} /> : null}
            </View>
          ) : null}
          {hostLabel ? <HostTag label={hostLabel} /> : null}
          {!stale && session.voicePresence ? (
            <View style={styles.voiceRow}>
              <VoicePresenceChip presence={session.voicePresence} />
            </View>
          ) : null}
          {session.groups !== undefined && session.groups.length > 0 ? (
            <View style={styles.groups} accessibilityLabel={t('nativeDashboard.sessions.groups', 'groups')}>
              {session.groups.map((group) => (
                <Badge key={group} tone="neutral" size="xs">
                  {group}
                </Badge>
              ))}
            </View>
          ) : null}
          {session.error ? (
            <Text style={styles.error} numberOfLines={3}>
              {session.error}
            </Text>
          ) : null}
        </View>
        {!stale ? (
          <IconButton
            label={t('nativeDashboard.sessions.actions', '{name} actions', { name })}
            onPress={() => onMenu(session)}
          >
            <KebabIcon size={16} color="dim" />
          </IconButton>
        ) : null}
      </Pressable>
      {/* A pending reservation has no runtime, so it sits beside the row and never opens the session. */}
      {session.pendingSetups.map((setup) => (
        // Drawn as a child row on the same rail line, so the list keeps one rhythm and one text edge.
        <View key={setup.id} style={[styles.quietCard, styles.quietNested]}>
          <View style={[styles.quietAvatar, styles.quietAvatarNested, styles.quietSetupMark]}>
            {setup.failed ? <AlertIcon size={13} color="red" /> : <ForkIcon size={13} color="dim" />}
          </View>
          <View style={styles.cardText}>
            <Text style={[styles.name, styles.quietNestedName]} numberOfLines={1}>
              {setup.name}
            </Text>
            <Text style={styles.setupStatus(setup.failed)}>{setup.status}</Text>
            {setup.recovery ? (
              <Text style={styles.recovery} accessibilityRole={setup.failed ? 'alert' : undefined}>
                {setup.recovery}
              </Text>
            ) : null}
          </View>
          {!stale && onSetupMenu ? (
            <IconButton
              label={t('nativeDashboard.sessions.setupActions', '{name} setup actions', { name: setup.name })}
              onPress={() => onSetupMenu(setup)}
            >
              <KebabIcon size={16} color="dim" />
            </IconButton>
          ) : null}
        </View>
      ))}
    </>
  );
}

function WorkspaceHeader({
  workspace,
  actions,
  onWorkspaceMenu,
  onCreate,
  onOpen,
  merged = false,
  stale = false,
  compact = false,
  quiet = false,
  git,
}: {
  workspace: WebTemplateRailWorkspace;
  actions: NativeTemplateSessionsActions;
  onCreate?: () => void;
  onOpen?: () => void;
  merged?: boolean;
  stale?: boolean;
  /** A compact row for a workspace without sessions. */
  compact?: boolean;
  /** The quiet look: a small dim label with no folder mark, as the Elegant rail heads a workspace. */
  quiet?: boolean;
  onWorkspaceMenu: (workspace: WebTemplateRailWorkspace) => void;
  /** The branch every card here reports, shown once; absent when the header could stand for several checkouts. */
  git?: WebTemplateRailWorkspace['git'];
}) {
  const t = useT();
  const canCreate = !workspace.legacy && workspace.available && (!stale || merged);
  const create = onCreate ?? (() => actions.createSession(workspace.id));
  const row = (
    <>
      {quiet ? null : <FolderIcon size={16} color="dim" />}
      <Pressable
        style={[styles.groupText, styles.workspaceLink]}
        accessibilityRole={onOpen ? 'button' : 'header'}
        accessibilityLabel={
          onOpen
            ? t('nativeDashboard.sessions.openWorkspace', 'Open {name} workspace', { name: workspace.name })
            : workspace.name
        }
        disabled={!onOpen}
        onPress={onOpen}
      >
        <Text style={quiet ? styles.quietGroupName : compact ? styles.compactName : styles.groupName} numberOfLines={1}>
          {workspace.name}
        </Text>
        {git ? (
          <View style={styles.branchRow}>
            <BranchText git={git} />
          </View>
        ) : null}
      </Pressable>
      {workspace.legacy ? null : (
        <>
          {canCreate ? (
            <IconButton
              label={t('nativeDashboard.sessions.newSessionIn', 'New session in {name}', { name: workspace.name })}
              onPress={create}
            >
              <PlusIcon size={18} color="dim" />
            </IconButton>
          ) : null}
          {!stale || merged ? (
            <IconButton
              label={t('nativeDashboard.sessions.actions', '{name} actions', { name: workspace.name })}
              onPress={() => onWorkspaceMenu(workspace)}
            >
              <KebabIcon size={16} color="dim" />
            </IconButton>
          ) : null}
        </>
      )}
    </>
  );
  return (
    <View style={styles.group}>
      <View style={[styles.groupHead, compact && styles.compactHead]} accessibilityRole="header">
        {row}
      </View>
    </View>
  );
}

/** Workspaces without sessions, folded into one quiet group below the list. */
function OtherWorkspaces({
  count,
  open,
  afterList,
  onToggle,
  children,
  quiet = false,
}: {
  quiet?: boolean;
  count: number;
  open: boolean;
  afterList: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  const t = useT();
  return (
    <View style={[styles.other, afterList && styles.otherAfterList]}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t('nativeDashboard.sessions.otherLabel', '{count} workspaces without sessions', {
          count,
        })}
        accessibilityState={{ expanded: open }}
        onPress={onToggle}
        style={({ pressed }) => [styles.otherHead, pressed && styles.iconPressed]}
      >
        {open ? <ChevronDownIcon size={16} color="dim" /> : <ChevronRightIcon size={16} color="dim" />}
        <Text style={quiet ? styles.quietGroupName : styles.otherLabel}>
          {t('nativeDashboard.sessions.other', 'Workspaces without sessions')}
        </Text>
        <Text style={styles.otherCount}>{count}</Text>
      </Pressable>
      {open ? children : null}
    </View>
  );
}

/** Display grouping never rewrites workspace or session identity. */
export function sessionSections(
  workspaces: readonly WebTemplateRailWorkspace[],
  presentation?: NativeTemplateSessionsProps['hostPresentation'],
  selectedHost: string | null = null,
) {
  const filter = presentation?.hosts.some(({ id }) => id === selectedHost) ? selectedHost : null;
  const visible = workspaces.filter((workspace) => {
    const owner = presentation?.hostForId[workspace.id];
    if (owner && !presentation?.hosts.some(({ id }) => id === owner)) return false;
    return filter === null || owner === filter;
  });
  const sections: {
    key: string;
    workspace: WebTemplateRailWorkspace;
    members: WebTemplateRailWorkspace[];
    data: readonly WebTemplateRailSession[];
  }[] = [];
  for (const workspace of [
    ...visible.filter((item) => item.kind === 'session'),
    ...visible.filter((item) => item.kind !== 'session'),
  ]) {
    if (workspace.kind === 'session' && workspace.sessions.length === 0) continue;
    const existing =
      workspace.kind === 'session'
        ? sections.find((section) => section.workspace.kind === 'session')
        : presentation && presentation.hosts.length > 1 && !workspace.legacy
          ? sections.find(
              (section) =>
                section.workspace.kind !== 'session' &&
                !section.workspace.legacy &&
                section.workspace.name === workspace.name,
            )
          : undefined;
    if (existing) {
      existing.members.push(workspace);
      existing.data = [...existing.data, ...workspace.sessions];
      existing.workspace = { ...existing.workspace, available: existing.workspace.available || workspace.available };
    } else sections.push({ key: workspace.id, workspace, members: [workspace], data: workspace.sessions });
  }
  return sections.flatMap((section) => {
    if (section.workspace.kind === 'session') return [{ ...section, showWorkspace: false }];
    // Like a single computer, an empty computer stays out of the list; the heading still offers every member.
    const busy = section.members.filter((workspace) => workspace.sessions.length > 0);
    return (busy.length > 0 ? busy : section.members).map((workspace, index) => ({
      key: workspace.id,
      workspace,
      members: section.members,
      data: workspace.sessions,
      showWorkspace: index === 0,
    }));
  });
}

/** The Sessions view over the shown workspaces, each row naming its workspace. */
export function sessionTimeline(sections: ReturnType<typeof sessionSections>, work?: ReadonlyMap<string, Work>) {
  return timelineOf(
    sections.flatMap((section) =>
      section.data.map((session) => {
        const own = work?.get(session.id);
        return {
          session,
          workspaceName: section.workspace.kind === 'session' ? undefined : section.workspace.name,
          workNeedsYou: own !== undefined && own.waiting + own.failed > 0,
        };
      }),
    ),
  );
}
export function SessionCreateMenu({
  onCreateWorkspace,
  onCreateSession,
  onCreateCoordinator,
  coordinatorDisabled = false,
  workspaceDisabled = false,
  sessionDisabled = false,
  defaultOpen = false,
}: {
  onCreateWorkspace?: () => void;
  onCreateSession?: () => void;
  onCreateCoordinator?: () => void;
  coordinatorDisabled?: boolean;
  workspaceDisabled?: boolean;
  sessionDisabled?: boolean;
  defaultOpen?: boolean;
}) {
  const t = useT();
  return (
    <DropdownMenu defaultOpen={defaultOpen}>
      <DropdownMenuTrigger
        variant="ghost"
        size="icon"
        accessibilityLabel={t('nativeDashboard.sessions.createMenu', 'Create')}
      >
        <PlusIcon size={18} color="dim" />
      </DropdownMenuTrigger>
      <DropdownMenuContent>
        {onCreateCoordinator ? (
          <DropdownMenuItem disabled={coordinatorDisabled} onSelect={onCreateCoordinator}>
            {t('nativeDashboard.sessions.createBot', 'Create assistant')}
          </DropdownMenuItem>
        ) : null}
        {onCreateWorkspace ? (
          <DropdownMenuItem disabled={workspaceDisabled} onSelect={onCreateWorkspace}>
            {t('nativeDashboard.sessions.createWorkspace', 'Create workspace')}
          </DropdownMenuItem>
        ) : null}
        {onCreateSession ? (
          <DropdownMenuItem disabled={sessionDisabled} onSelect={onCreateSession}>
            {t('nativeDashboard.sessions.createSession', 'Create session without a workspace')}
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * The cockpit's workspace groups, with quiet computer subgroups in the All hosts view.
 * `quiet` draws the Elegant rail's look: chat-list rows and small labels, no boxes or folder marks.
 */
export function SessionsScreen({
  workspaces,
  openSession,
  openWorkspace,
  actions,
  setHeaderAction,
  hostPresentation,
  otherWorkspacesOpen,
  setOtherWorkspacesOpen,
  sessionView,
  setSessionView,
  pinnedSessionIds,
  pinError,
  notices,
  updateRequired,
  quiet = false,
}: NativeTemplateSessionsProps & { quiet?: boolean }) {
  const t = useT();
  const [selectedHost, setSelectedHost] = useState<string | null>(hostPresentation?.initialHostId ?? null);
  const selected = hostPresentation?.hosts.some(({ id }) => id === selectedHost) ? selectedHost : null;
  if (selectedHost !== selected) setSelectedHost(selected);
  const hosts = hostPresentation?.hosts ?? NO_HOSTS;
  const pinnedSessions = useMemo(() => {
    if (!pinnedSessionIds || pinnedSessionIds.length === 0) return [];
    const hostLabels = Object.fromEntries(hosts.map((host) => [host.id, host.label]));
    const visibleWorkspaces = workspaces
      .filter((workspace) => {
        const owner = hostPresentation?.hostForId[workspace.id];
        if (owner && !hosts.some(({ id }) => id === owner)) return false;
        return selected === null || owner === selected;
      })
      .map((workspace) => ({
        ...workspace,
        sessions: workspace.sessions.filter(
          (session) =>
            !(
              hostPresentation !== undefined &&
              hosts.find((h) => h.id === hostPresentation.hostForId[session.id])?.status !== 'connected'
            ),
        ),
      }));
    return buildPinnedRailSessions(visibleWorkspaces, pinnedSessionIds, hostLabels, hostPresentation?.hostForId);
  }, [workspaces, pinnedSessionIds, hosts, hostPresentation, selected]);
  const { sections, idle, timeline, work } = useMemo(() => {
    // An unreachable computer's sessions keep their place but promise no live state.
    const { work, ownerOf } = railWork(
      workspaces.flatMap((workspace) =>
        workspace.sessions.map((session): WebTemplateRailSession => {
          if (
            hostPresentation === undefined ||
            hosts.find(({ id }) => id === hostPresentation.hostForId[session.id])?.status === 'connected'
          )
            return session;
          const { clock: _clock, waitingCount: _waiting, statusTone: _tone, workflows: _runs, ...known } = session;
          return {
            ...known,
            status: t('nativeDashboard.sessions.lastKnown', 'Last known'),
            running: false,
            awaitingInput: false,
            active: false,
          };
        }),
      ),
    );
    const pinnedIds = new Set(pinnedSessions.map(({ session }) => session.id));
    // Only a workspace holding folded work or pinned sessions is copied, so the rest keep their identity for list windowing.
    const rows = workspaces.map((workspace) =>
      workspace.sessions.some(({ id }) => ownerOf.has(id) || pinnedIds.has(id))
        ? { ...workspace, sessions: workspace.sessions.filter(({ id }) => !ownerOf.has(id) && !pinnedIds.has(id)) }
        : workspace,
    );
    const all = sessionSections(rows, hostPresentation, selected);
    // A heading whose every computer has no session folds into one quiet group below the list.
    const isIdle = (section: (typeof all)[number]) =>
      section.workspace.kind !== 'session' && section.members.every((member) => member.sessions.length === 0);
    return {
      sections: all.filter((section) => !isIdle(section)),
      idle: all.filter((section) => section.showWorkspace && isIdle(section)),
      timeline: sessionTimeline(all, work),
      work,
    };
  }, [workspaces, hostPresentation, hosts, selected, pinnedSessions, t]);
  const summaries = useStore(railSummaries, (state) => state);
  const workspaceSections = useMemo(
    () =>
      sections.map((section) => ({
        ...section,
        ...groupRailSessions(section.data, summaries),
      })),
    [sections, summaries],
  );
  // An older phone app keeps no choice, so the group remembers it for this screen only.
  const [localOtherOpen, setLocalOtherOpen] = useState(false);
  const otherOpen = otherWorkspacesOpen ?? localOtherOpen;
  const [localView, setLocalView] = useState<NativeSessionView>('workspaces');
  const view = sessionView ?? localView;
  const [viewing, setViewing] = useState(false);
  const hostOf = (id: string) => hosts.find((host) => host.id === hostPresentation?.hostForId[id]);
  const canAct = (host: (typeof hosts)[number] | undefined) =>
    host !== undefined && (host.ready ?? host.status === 'connected');
  const stale = (id: string) => hostPresentation !== undefined && hostOf(id)?.status !== 'connected';
  const inert = (id: string) => stale(id) && !canAct(hostOf(id));
  const shownHosts = useMemo(
    () => (selected === null ? hosts : hosts.filter((host) => host.id === selected)),
    [hosts, selected],
  );
  const allHostsConnected = shownHosts.every((host) => host.status === 'connected');
  const announcedStalled = useRef<Set<string>>(new Set());
  useEffect(() => {
    const currentStalled = new Set<string>();
    for (const host of shownHosts) {
      if (host.status === 'connecting' && host.stalled) {
        currentStalled.add(host.id);
        if (!announcedStalled.current.has(host.id)) {
          AccessibilityInfo.announceForAccessibility(
            t('nativeDashboard.sessions.feedStalled', "Couldn't load live updates from {host}.", {
              host: host.label,
            }),
          );
        }
      }
    }
    announcedStalled.current = currentStalled;
  }, [shownHosts, t]);
  const [choosing, setChoosing] = useState<
    readonly WebTemplateRailWorkspace[] | 'add' | 'general' | 'coordinator' | null
  >(null);
  const [chooseAction, setChooseAction] = useState<'create' | 'menu' | 'open'>('create');
  const [addHost, setAddHost] = useState<string | null>(null);
  const [sessionMenu, setSessionMenu] = useState<string | null>(null);
  const [workspaceMenu, setWorkspaceMenu] = useState<string | null>(null);
  const [groupsFor, setGroupsFor] = useState<string | null>(null);
  const [setupMenu, setSetupMenu] = useState<{ sessionId: string; setup: WebTemplateRailPendingSetup } | null>(null);
  // Sessions whose work the person opened. Nothing else opens or closes one.
  const [openWork, setOpenWork] = useState<ReadonlySet<string>>(new Set());
  const toggle = (id: string) => (current: ReadonlySet<string>) => {
    const next = new Set(current);
    if (!next.delete(id)) next.add(id);
    return next;
  };
  const [adding, setAdding] = useState(false);
  const { addWorkspace, searchDirectories, listDirectory } = actions;
  const addActions =
    hosts.length > 0
      ? hosts.find(({ id }) => id === addHost)?.addWorkspaceActions
      : addWorkspace && searchDirectories && listDirectory
        ? { addWorkspace, searchDirectories, listDirectory }
        : undefined;
  const canAdd =
    hosts.length > 0 ? hosts.some((host) => host.addWorkspaceActions !== undefined) : addActions !== undefined;
  const beginAdd = useCallback(() => {
    if (hosts.length > 1) {
      setChoosing('add');
      return;
    }
    if (hosts.length === 1) {
      if (!canAct(hosts[0])) return;
      setAddHost(hosts[0]!.id);
    }
    setAdding(true);
  }, [hosts]);
  // Hosts rebuild `actions` every render; refs keep the header menu stable so setHeaderAction cannot loop.
  const generalAction = useRef(actions.createGeneralSession);
  const coordinatorAction = useRef(actions.addCoordinator);
  useEffect(() => {
    generalAction.current = actions.createGeneralSession;
    coordinatorAction.current = actions.addCoordinator;
  }, [actions.createGeneralSession, actions.addCoordinator]);
  const canGeneral =
    hosts.length > 0
      ? hosts.some((host) => host.createGeneralSession !== undefined)
      : actions.createGeneralSession !== undefined;
  const beginGeneral = useCallback(() => {
    const host = hosts.find((host) => host.id === selected) ?? (hosts.length === 1 ? hosts[0] : undefined);
    if (host) {
      if (canAct(host)) host.createGeneralSession?.();
    } else if (hosts.length > 1) setChoosing('general');
    else generalAction.current?.();
  }, [hosts, selected]);
  const [coordinatorError, setCoordinatorError] = useState('');
  const [coordinatorBusy, setCoordinatorBusy] = useState(false);
  const coordinatorHosts = useMemo(() => hosts.filter((host) => host.createCoordinator), [hosts]);
  const canCoordinator = hosts.length > 0 ? coordinatorHosts.length > 0 : actions.addCoordinator !== undefined;
  const createCoordinator = useCallback(
    async (host?: (typeof hosts)[number]) => {
      if (coordinatorBusy || (host && host.status !== 'connected')) return;
      setCoordinatorBusy(true);
      setCoordinatorError('');
      try {
        const result = host ? await host.createCoordinator?.() : await coordinatorAction.current?.();
        if (result) setCoordinatorError(result.error);
      } catch (cause) {
        setCoordinatorError(
          cause instanceof Error
            ? cause.message
            : t('nativeDashboard.sessions.createBotFailed', 'Could not create assistant'),
        );
      } finally {
        setCoordinatorBusy(false);
      }
    },
    [coordinatorBusy, t],
  );
  const beginCoordinator = useCallback(() => {
    const host = hosts.find((entry) => entry.id === selected) ?? (hosts.length === 1 ? hosts[0] : undefined);
    if (host || hosts.length === 0) void createCoordinator(host);
    else setChoosing('coordinator');
  }, [hosts, selected, createCoordinator]);
  const workspaceDisabled = hosts.length === 1 && !canAct(hosts[0]);
  const generalHost = hosts.find((host) => host.id === selected) ?? (hosts.length === 1 ? hosts[0] : undefined);
  const sessionDisabled =
    generalHost !== undefined && (!canAct(generalHost) || generalHost.createGeneralSession === undefined);
  const createMenu = useMemo(
    () => (
      <SessionCreateMenu
        onCreateCoordinator={
          canCoordinator && (!generalHost || coordinatorHosts.includes(generalHost)) ? beginCoordinator : undefined
        }
        coordinatorDisabled={coordinatorBusy || (generalHost !== undefined && generalHost.status !== 'connected')}
        onCreateWorkspace={canAdd ? beginAdd : undefined}
        onCreateSession={canGeneral ? beginGeneral : undefined}
        workspaceDisabled={workspaceDisabled}
        sessionDisabled={sessionDisabled}
      />
    ),
    [
      canAdd,
      canGeneral,
      beginAdd,
      beginGeneral,
      workspaceDisabled,
      sessionDisabled,
      canCoordinator,
      coordinatorBusy,
      generalHost,
      coordinatorHosts,
      beginCoordinator,
    ],
  );
  const views = viewsOf(t);
  const viewTitle = views.find(({ value }) => value === view)!.title;
  const headerAction = useMemo(
    () => (
      <View style={styles.titleActions}>
        <IconButton
          label={t('nativeDashboard.sessions.viewLabel', 'View: {title}', { title: viewTitle })}
          onPress={() => setViewing(true)}
        >
          <SlidersIcon size={18} color="dim" />
        </IconButton>
        {canGeneral || canAdd || canCoordinator ? createMenu : null}
      </View>
    ),
    [viewTitle, canGeneral, canAdd, canCoordinator, createMenu],
  );
  // The app owns the title, including when the list is empty.
  useEffect(() => {
    if (!setHeaderAction) return;
    setHeaderAction(headerAction);
    return () => setHeaderAction(null);
  }, [setHeaderAction, headerAction]);
  const allSessions = workspaces.flatMap((workspace) => workspace.sessions);
  const sessions = allSessions.filter((session) => !stale(session.id));
  // Omit the profile line when every session uses the same persona.
  const showPersona =
    new Set(workspaces.flatMap((workspace) => workspace.sessions).map((session) => session.profile?.name ?? 'po'))
      .size > 1;
  const { setSessionGroups, renameGroup, deleteGroup, refreshHostSessions, removePendingSetup } = actions;
  // Older phone apps lack these, so their entries stay hidden rather than failing on tap.
  const groupActions =
    setSessionGroups && renameGroup && deleteGroup
      ? {
          setSessionGroups,
          renameGroup,
          deleteGroup,
          ...(refreshHostSessions ? { refreshHostSessions } : {}),
        }
      : undefined;
  const groupsWorkspace =
    groupsFor === null
      ? undefined
      : workspaces.find((workspace) => workspace.sessions.some((session) => session.id === groupsFor));
  const groupsWorkspaceLabel =
    groupsWorkspace?.kind === 'session' ? t('nativeDashboard.sessions.home', 'Home') : groupsWorkspace?.name;
  const createIn = (section: (typeof sections)[number]) => {
    // Always choose for a merged heading, even while viewing a filtered computer.
    const members = workspaces.filter((entry) => !entry.legacy && entry.name === section.workspace.name);
    if (hosts.length > 1 && members.length > 1) {
      setChooseAction('create');
      setChoosing(members);
    } else if (!stale(section.workspace.id)) actions.createSession(section.workspace.id);
  };
  // The same rule as the heading's plus button, so the empty card never offers what the heading hides.
  const canCreateIn = (section: (typeof sections)[number]) =>
    !section.workspace.legacy &&
    section.members.some((member) => member.available) &&
    (!stale(section.workspace.id) || section.members.length > 1);
  const workspaceHeader = (section: (typeof sections)[number], compact = false) => (
    <WorkspaceHeader
      workspace={{ ...section.workspace, available: section.members.some((member) => member.available) }}
      actions={actions}
      onOpen={
        openWorkspace && !section.workspace.legacy
          ? () => {
              const members = workspaces.filter((entry) => !entry.legacy && entry.name === section.workspace.name);
              if (hosts.length > 1 && members.length > 1) {
                setChooseAction('open');
                setChoosing(members);
              } else openWorkspace(section.workspace.id);
            }
          : undefined
      }
      onWorkspaceMenu={(entry) => {
        const members = workspaces.filter((workspace) => !workspace.legacy && workspace.name === entry.name);
        if (hosts.length > 1 && members.length > 1) {
          setChooseAction('menu');
          setChoosing(members);
        } else if (!stale(entry.id)) setWorkspaceMenu(entry.id);
      }}
      stale={stale(section.workspace.id)}
      merged={section.members.length > 1}
      {...(section.members.length === 1 && section.workspace.git ? { git: section.workspace.git } : {})}
      compact={compact}
      quiet={quiet}
      onCreate={() => createIn(section)}
    />
  );
  const Card = quiet ? QuietSessionCard : SessionCard;
  const sessionCard = (
    session: WebTemplateRailSession,
    hostLabel: string | undefined,
    flat?: { workspaceName?: string; age?: number },
    showBranch = true,
  ) => (
    <View style={styles.sessionRow}>
      <Card
        session={session}
        scope={
          workspaces.find((workspace) => workspace.sessions.some((entry) => entry.id === session.id))?.kind ===
          'session'
            ? t('nativeDashboard.sessions.home', 'Home')
            : workspaces.find((workspace) => workspace.sessions.some((entry) => entry.id === session.id))?.name
        }
        stale={stale(session.id)}
        inert={inert(session.id)}
        hostLabel={hostLabel}
        {...(flat ? { flat: true, ...flat } : {})}
        showPersona={showPersona}
        showBranch={showBranch}
        onOpen={openSession}
        onMenu={(entry) => setSessionMenu(entry.id)}
        {...(removePendingSetup
          ? {
              onSetupMenu: (setup: WebTemplateRailPendingSetup) => setSetupMenu({ sessionId: session.id, setup }),
            }
          : {})}
      />
      {work.has(session.id) ? (
        <SessionWork
          name={session.identity?.name || session.name || t('nativeDashboard.sessionMenus.untitled', 'Untitled')}
          work={work.get(session.id)!}
          open={openWork.has(session.id)}
          quiet={quiet}
          stale={stale}
          inert={inert}
          onToggle={() => setOpenWork(toggle(session.id))}
          onOpen={openSession}
          onMenu={(entry) => setSessionMenu(entry.id)}
        />
      ) : null}
    </View>
  );
  const listEmpty = allHostsConnected ? (
    <EmptyState
      size="page"
      icon={<MessageIcon size={24} />}
      title={
        selected
          ? t('nativeDashboard.sessions.emptyHost', 'No sessions on this computer')
          : t('nativeDashboard.sessions.empty', 'No sessions yet')
      }
      description={
        canGeneral
          ? t('nativeDashboard.sessions.emptyGeneral', 'Start a session to work with Po. No workspace needed.')
          : canAdd
            ? t('nativeDashboard.sessions.emptyAdd', 'Add a workspace to start working with Po.')
            : t('nativeDashboard.sessions.emptyHint', 'Sessions you start in Po on your computer show here.')
      }
      {...(canGeneral
        ? {
            action: {
              label: t('nativeDashboard.sessions.newSession', 'New session'),
              onAction: beginGeneral,
              disabled: sessionDisabled,
            },
          }
        : canAdd
          ? {
              action: {
                label: t('nativeDashboard.sessions.addWorkspace', 'Add workspace'),
                onAction: beginAdd,
                disabled: workspaceDisabled,
              },
            }
          : {})}
    />
  ) : undefined;
  const listHeader = (
    <View style={styles.listHeader}>
      {notices?.map(({ id, message }) => (
        <InfoStrip key={id} message={message} />
      ))}
      {/* Every session is unreachable until the app updates; said here so it shows with no session to open. */}
      {updateRequired ? (
        <Text style={styles.updateRequired} accessibilityLiveRegion="polite">
          {updateRequired}
        </Text>
      ) : null}
      {/* The phone's host drawer picks the computer; the list only honours its initial choice. */}
      {hosts
        .filter((host) => host.status !== 'connected' && (selected === null || selected === host.id))
        .map((host) =>
          // Still connecting is not a problem yet: one quiet line, no panel and no Retry, unless the live feed stalled.
          host.status === 'connecting' && !host.stalled ? (
            <View key={host.id} style={styles.connecting}>
              <Spinner />
              <Text style={styles.connectingText} accessibilityLiveRegion="polite">
                {host.ready
                  ? t('nativeDashboard.sessions.loadingLive', 'Loading live updates from {host}…', {
                      host: host.label,
                    })
                  : t('nativeDashboard.sessions.hostConnecting', 'Connecting to {host}…', { host: host.label })}
              </Text>
            </View>
          ) : (
            <InfoStrip
              key={host.id}
              message={
                host.status === 'connecting' && host.stalled
                  ? t('nativeDashboard.sessions.feedStalled', "Couldn't load live updates from {host}.", {
                      host: host.label,
                    })
                  : host.status === 'update_required'
                    ? t('nativeDashboard.sessions.hostUpdate', '{host} needs an app update. Sessions are read-only.', {
                        host: host.label,
                      })
                    : t('nativeDashboard.sessions.hostOffline', '{host} is offline. Showing last known sessions.', {
                        host: host.label,
                      })
              }
              actionLabel={t('nativeDashboard.sessions.retry', 'Retry')}
              onAction={host.onRetry}
            />
          ),
        )}
      {coordinatorError ? (
        <Text style={styles.error} accessibilityRole="alert">
          {coordinatorError}
        </Text>
      ) : null}
      {setHeaderAction ? null : headerAction}
      {pinnedSessions.length > 0 || pinError ? (
        <View style={styles.pinnedSection} testID="pinned-sessions-section">
          {pinnedSessions.length > 0 ? (
            <>
              <SectionLabel style={styles.timelineLabel}>{t('nativeDashboard.sessions.pinned', 'Pinned')}</SectionLabel>
              {pinnedSessions.map(({ session, workspaceName, hostLabel }) => (
                <View key={session.id}>
                  {sessionCard(session, hostLabel, workspaceName === undefined ? {} : { workspaceName })}
                </View>
              ))}
            </>
          ) : null}
          {pinError ? (
            <Text style={styles.error} accessibilityRole="alert">
              {pinError}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
  return (
    <>
      {view === 'sessions' ? (
        <SectionList
          style={styles.screen}
          contentContainerStyle={styles.listContent}
          contentInsetAdjustmentBehavior="automatic"
          sections={timeline}
          keyExtractor={({ session }) => session.id}
          stickySectionHeadersEnabled={false}
          initialNumToRender={12}
          maxToRenderPerBatch={12}
          windowSize={5}
          renderSectionHeader={({ section }) => (
            <SectionLabel style={styles.timelineLabel}>{section.title}</SectionLabel>
          )}
          renderSectionFooter={({ section }) =>
            section === timeline[timeline.length - 1] ? null : <View style={styles.sectionGap} />
          }
          renderItem={({ item, section }) =>
            sessionCard(
              item.session,
              hosts.length > 1 && selected === null ? hostOf(item.session.id)?.label : undefined,
              {
                ...(item.workspaceName === undefined ? {} : { workspaceName: item.workspaceName }),
                // A waiting card shows its rose count instead.
                ...(section.key === 'recent' && item.session.lastActivityAt !== undefined
                  ? { age: item.session.lastActivityAt }
                  : {}),
              },
            )
          }
          {...(pinnedSessions.length > 0 ? {} : { ListEmptyComponent: listEmpty })}
          ListHeaderComponent={listHeader}
        />
      ) : (
        <SectionList
          style={styles.screen}
          contentContainerStyle={styles.listContent}
          contentInsetAdjustmentBehavior="automatic"
          sections={workspaceSections}
          keyExtractor={(session) => session.id}
          stickySectionHeadersEnabled={false}
          initialNumToRender={12}
          maxToRenderPerBatch={12}
          windowSize={5}
          renderSectionHeader={({ section }) =>
            section.workspace.kind === 'session' ? null : (
              <>
                {section.showWorkspace ? workspaceHeader(section) : null}
                <View style={styles.hostGroup}>
                  {/* One quiet row names the computer and path once, above its sessions. */}
                  {quiet && !(hosts.length > 1 && selected === null && hostOf(section.workspace.id)) ? null : (
                    <View style={quiet ? styles.quietHostRow : styles.hostRow} accessibilityRole="header">
                      {hosts.length > 1 && selected === null && hostOf(section.workspace.id) ? (
                        <>
                          <MonitorIcon size={14} color="dim" />
                          <Text style={styles.hostLabel} numberOfLines={1}>
                            {hostOf(section.workspace.id)!.label}
                            {quiet ? '' : ' ·'}
                          </Text>
                        </>
                      ) : null}
                      {/* The Elegant rail keeps the path out of the list; the workspace menu still names it. */}
                      {quiet ? null : (
                        <Text style={styles.groupRoot} numberOfLines={1} ellipsizeMode="middle">
                          {section.workspace.root}
                        </Text>
                      )}
                    </View>
                  )}
                  {/* A computer that is not connected has no current answer; its cached workspaces read unavailable. */}
                  {!section.workspace.available && !stale(section.workspace.id) ? (
                    <Text style={styles.unavailable}>
                      {t('nativeDashboard.sessions.unavailable', 'Workspace unavailable')}
                    </Text>
                  ) : null}
                  {section.data.length === 0 ? (
                    <EmptyState
                      size="compact"
                      icon={<MessageIcon size={16} />}
                      title={t('nativeDashboard.sessions.empty', 'No sessions yet')}
                      description={t(
                        'nativeDashboard.sessions.emptyWorkspace',
                        'Start one here, or resume an earlier session.',
                      )}
                      {...(canCreateIn(section)
                        ? {
                            action: {
                              label: t('nativeDashboard.sessions.newSession', 'New session'),
                              onAction: () => createIn(section),
                            },
                          }
                        : {})}
                    />
                  ) : null}
                </View>
              </>
            )
          }
          renderSectionFooter={({ section }) => {
            const next = workspaceSections[workspaceSections.indexOf(section) + 1];
            // A computer subgroup sits closer to its siblings than the next workspace does.
            return (
              <View style={next === undefined ? undefined : next.showWorkspace ? styles.sectionGap : styles.hostGap} />
            );
          }}
          renderItem={({ item: session, section }) => {
            const heading = section.headings?.get(session.id);
            const Icon = heading === 'personal' ? LockIcon : UsersIcon;
            return (
              <>
                {heading ? (
                  <View accessibilityRole="header" style={styles.visibilityHeader}>
                    <Icon size={16} color="dim" />
                    <Text style={styles.quietGroupName}>
                      {heading === 'personal'
                        ? t('webDashboard.rail.personalGroup', 'Personal')
                        : t('webDashboard.rail.sharedGroup', 'Shared')}
                    </Text>
                    <View style={styles.visibilityRule} />
                  </View>
                ) : null}
                {sessionCard(
                  session,
                  section.workspace.kind === 'session' && hosts.length > 1 && selected === null
                    ? hostOf(session.id)?.label
                    : undefined,
                  undefined,
                  // Only a header that shows the branch, over one checkout, lets a matching row drop its own.
                  !(
                    section.showWorkspace &&
                    section.members.length === 1 &&
                    !session.nested &&
                    section.workspace.git !== undefined &&
                    session.git?.branch === section.workspace.git.branch &&
                    session.git.dirty === section.workspace.git.dirty
                  ),
                )}
              </>
            );
          }}
          ListFooterComponent={
            idle.length > 0 ? (
              <OtherWorkspaces
                count={idle.length}
                open={otherOpen}
                afterList={sections.length > 0 || pinnedSessions.length > 0}
                quiet={quiet}
                onToggle={() => {
                  setLocalOtherOpen(!otherOpen);
                  setOtherWorkspacesOpen?.(!otherOpen);
                }}
              >
                {idle.map((section) => (
                  <View key={section.key} style={styles.otherRow}>
                    {workspaceHeader(section, true)}
                    {!section.members.some((member) => member.available || stale(member.id)) ? (
                      <Text style={styles.unavailable}>
                        {t('nativeDashboard.sessions.unavailable', 'Workspace unavailable')}
                      </Text>
                    ) : null}
                  </View>
                ))}
              </OtherWorkspaces>
            ) : undefined
          }
          {...(pinnedSessions.length > 0 ? {} : { ListEmptyComponent: listEmpty })}
          ListHeaderComponent={listHeader}
        />
      )}
      <SessionMenuSheet
        // One menu's step, error and busy flag never carry over to another session's.
        key={sessionMenu ?? ''}
        session={sessions.find((session) => session.id === sessionMenu) ?? null}
        actions={actions}
        scope={
          workspaces.find((workspace) => workspace.sessions.some((session) => session.id === sessionMenu))?.kind ===
          'session'
            ? t('nativeDashboard.sessions.home', 'Home')
            : workspaces.find((workspace) => workspace.sessions.some((session) => session.id === sessionMenu))?.name
        }
        {...(groupActions ? { onGroups: (session: WebTemplateRailSession) => setGroupsFor(session.id) } : {})}
        onClose={() => setSessionMenu(null)}
      />
      <WorkspaceMenuSheet
        workspace={workspaces.find((workspace) => workspace.id === workspaceMenu && !stale(workspace.id)) ?? null}
        actions={actions}
        onClose={() => setWorkspaceMenu(null)}
      />
      {groupActions ? (
        <SessionGroupsSheet
          session={allSessions.find((session) => session.id === groupsFor) ?? null}
          sessions={allSessions}
          actions={groupActions}
          hostPresentation={hostPresentation}
          workspaceLabel={groupsWorkspaceLabel}
          offline={groupsFor !== null && stale(groupsFor)}
          onClose={() => setGroupsFor(null)}
        />
      ) : null}
      {removePendingSetup ? (
        <SetupMenuSheet target={setupMenu} removePendingSetup={removePendingSetup} onClose={() => setSetupMenu(null)} />
      ) : null}
      {addActions && (hosts.length === 0 || canAct(hosts.find(({ id }) => id === addHost))) ? (
        <AddWorkspaceSheet
          open={adding}
          actions={addActions}
          onClose={() => {
            setAdding(false);
            setAddHost(null);
          }}
        />
      ) : null}
      <Sheet
        open={choosing !== null}
        onOpenChange={(open) => {
          if (!open) setChoosing(null);
        }}
      >
        <SheetContent>
          <SheetHeader>
            <SheetTitle>
              {choosing === 'add'
                ? t('nativeDashboard.sessions.chooseAdd', 'Add a workspace on')
                : choosing === 'coordinator'
                  ? t('nativeDashboard.sessions.chooseBot', 'Add an assistant on')
                  : choosing !== 'general' && chooseAction === 'open'
                    ? t('nativeDashboard.sessions.chooseOpen', 'Open on')
                    : choosing !== 'general' && chooseAction === 'menu'
                      ? t('nativeDashboard.sessions.chooseMenu', 'Which computer?')
                      : t('nativeDashboard.sessions.chooseStart', 'Start a session on')}
            </SheetTitle>
          </SheetHeader>
          <SheetBody>
            {choosing === 'coordinator'
              ? coordinatorHosts.map((host) => (
                  <ComputerRow
                    key={host.id}
                    name={host.label}
                    status={host.status}
                    disabled={coordinatorBusy || host.status !== 'connected'}
                    onPress={() => {
                      setChoosing(null);
                      void createCoordinator(host);
                    }}
                  />
                ))
              : choosing === 'general'
                ? hosts.map((host) => (
                    <ComputerRow
                      key={host.id}
                      name={host.label}
                      status={host.status}
                      disabled={!canAct(host) || !host.createGeneralSession}
                      onPress={() => {
                        setChoosing(null);
                        host.createGeneralSession?.();
                      }}
                    />
                  ))
                : choosing === 'add'
                  ? hosts.map((host) => (
                      <ComputerRow
                        key={host.id}
                        name={host.label}
                        status={host.status}
                        disabled={!canAct(host) || !host.addWorkspaceActions}
                        onPress={() => {
                          setAddHost(host.id);
                          setChoosing(null);
                          setAdding(true);
                        }}
                      />
                    ))
                  : choosing?.map((workspace) => (
                      <ComputerRow
                        key={workspace.id}
                        name={hostOf(workspace.id)?.label ?? workspace.name}
                        path={workspace.root}
                        status={hostOf(workspace.id)?.status ?? 'connected'}
                        disabled={chooseAction !== 'open' && (stale(workspace.id) || !workspace.available)}
                        onPress={() => {
                          setChoosing(null);
                          if (chooseAction === 'open') openWorkspace?.(workspace.id);
                          else if (chooseAction === 'menu') setWorkspaceMenu(workspace.id);
                          else actions.createSession(workspace.id);
                        }}
                      />
                    ))}
          </SheetBody>
        </SheetContent>
      </Sheet>
      <SessionViewSheet
        open={viewing}
        view={view}
        onClose={() => setViewing(false)}
        onChoose={(value) => {
          setLocalView(value);
          setSessionView?.(value);
          setViewing(false);
        }}
      />
    </>
  );
}

/** The View sheet: how the Sessions screen lists its sessions. */
export function SessionViewSheet({
  open,
  view,
  onClose,
  onChoose,
}: {
  open: boolean;
  view: NativeSessionView;
  onClose: () => void;
  onChoose: (view: NativeSessionView) => void;
}) {
  const t = useT();
  const views = viewsOf(t);
  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <SheetContent>
        <SheetHeader>
          <SheetTitle>{t('nativeDashboard.sessions.viewTitle', 'View')}</SheetTitle>
        </SheetHeader>
        <SheetBody>
          <View style={styles.viewOptions}>
            {views.map(({ value, title, description, Icon }) => (
              <ListRow
                key={value}
                title={title}
                description={description}
                leading={<Icon size={20} color={value === view ? 'green' : 'dim'} />}
                trailing={value === view ? <CheckIcon size={18} color="green" /> : null}
                selected={value === view}
                disclosure={false}
                style={[styles.viewOption, value === view && styles.viewOptionSelected]}
                onPress={() => onChoose(value)}
              />
            ))}
          </View>
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}

const styles = StyleSheet.create((theme) => {
  const sans = fontOf(theme.fontFamily.sans);
  const text = (size: 'xs' | 'sm' | 'base' | 'lg', color: string) => ({
    fontFamily: sans,
    fontSize: theme.fontSize[size],
    lineHeight: theme.lineHeight[size],
    color,
  });
  return {
    // The cockpit's rail surface: this screen is the phone's rail.
    screen: { flex: 1, backgroundColor: theme.colors.rail },
    content: { padding: theme.spacing(4), gap: theme.spacing(6) },
    listContent: { padding: theme.spacing(4) },
    listHeader: { gap: theme.spacing(3), paddingBottom: theme.spacing(4) },
    titleActions: { flexDirection: 'row', alignItems: 'center' },
    timelineLabel: { paddingHorizontal: theme.spacing(1), paddingBottom: theme.spacing(1) },
    viewOptions: { gap: theme.spacing(2) },
    viewOption: { borderRadius: theme.borderRadius.lg, borderWidth: 1, borderColor: theme.colors['border-soft'] },
    viewOptionSelected: { borderColor: theme.colors['edge-green'] },
    sectionGap: { height: theme.spacing(6) },
    sessionRow: { gap: theme.spacing(1), paddingTop: theme.spacing(1) },
    group: { gap: theme.spacing(1) },
    // The content gap already spaces the heading from the first group, so it pulls up into it.
    railHead: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: theme.spacing(1),
      marginBottom: -theme.spacing(4),
    },
    listRailHead: { marginBottom: theme.spacing(2) },
    railTitle: { ...text('lg', theme.colors.hi), fontWeight: theme.fontWeight.semibold, flex: 1 },
    groupHead: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(2),
      paddingHorizontal: theme.spacing(1),
      paddingBottom: theme.spacing(2),
    },
    groupText: { flex: 1, minWidth: 0 },
    workspaceLink: { minHeight: 44, justifyContent: 'center' },
    groupName: { ...text('lg', theme.colors.hi), fontWeight: theme.fontWeight.semibold },
    groupRoot: { ...text('sm', theme.colors.dim), fontFamily: fontOf(theme.fontFamily.mono), flexShrink: 1 },
    hostGroup: { gap: theme.spacing(1), paddingHorizontal: theme.spacing(1), paddingBottom: theme.spacing(1) },
    hostGap: { height: theme.spacing(3) },
    hostRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(1.5),
      paddingBottom: theme.spacing(2),
      borderBottomWidth: 1,
      borderColor: theme.colors['border-soft'],
    },
    // The host name keeps its room; the path gives way first.
    hostLabel: { ...text('sm', theme.colors.dim), flexShrink: 0, maxWidth: '60%' },
    unavailable: { ...text('sm', theme.colors.red), paddingHorizontal: theme.spacing(1) },
    connecting: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(2),
      paddingHorizontal: theme.spacing(1),
    },
    connectingText: { ...text('sm', theme.colors.dim), flex: 1 },
    // Workspaces without sessions, folded below the list into one quiet row.
    other: { gap: theme.spacing(1) },
    otherAfterList: { marginTop: theme.spacing(6) },
    otherHead: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(2),
      minHeight: 44,
      paddingHorizontal: theme.spacing(1),
      borderRadius: theme.borderRadius.lg,
    },
    otherLabel: { ...text('lg', theme.colors.hi), fontWeight: theme.fontWeight.semibold, flex: 1 },
    // A neutral count, apart from the rose counts of things waiting on the person.
    otherCount: {
      ...text('xs', theme.colors.dim),
      minWidth: 22,
      paddingHorizontal: theme.spacing(1.5),
      borderRadius: 11,
      overflow: 'hidden',
      textAlign: 'center',
      backgroundColor: theme.colors.panel,
    },
    otherRow: { marginLeft: theme.spacing(4) },
    compactHead: { paddingBottom: 0 },
    compactName: { ...text('base', theme.colors.hi), fontWeight: theme.fontWeight.medium },
    // The cockpit's dashed empty card.
    empty: {
      gap: theme.spacing(3),
      paddingHorizontal: theme.spacing(4),
      paddingVertical: theme.spacing(5),
      borderRadius: theme.borderRadius.lg,
      borderWidth: 1,
      borderStyle: 'dashed',
      borderColor: theme.colors.border,
    },
    emptyText: text('sm', theme.colors.dim),
    emptyButton: { justifyContent: 'flex-start', backgroundColor: theme.colors.panel },
    card: {
      gap: theme.spacing(2),
      padding: theme.spacing(3),
      borderRadius: theme.borderRadius.lg,
      borderWidth: 1,
      // Flat like the cockpit card: no fill or edge until pressed or active.
      borderColor: 'transparent',
    },
    cardPressed: { backgroundColor: theme.colors.panel },
    cardActive: { backgroundColor: theme.colors['tint-green'], borderColor: theme.colors['edge-green'] },
    cardInert: { opacity: 0.4 },
    // The Elegant rail: no edges, the row only fills when pressed or open.
    quietCard: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: theme.spacing(3),
      paddingVertical: theme.spacing(2.5),
      paddingLeft: theme.spacing(2.5),
      borderRadius: theme.borderRadius.lg,
    },
    quietNested: {
      marginLeft: theme.spacing(7),
      paddingVertical: theme.spacing(1.5),
      borderLeftWidth: 1,
      borderTopLeftRadius: 0,
      borderBottomLeftRadius: 0,
      borderColor: theme.colors['border-soft'],
    },
    quietAvatar: {
      width: 40,
      height: 40,
      borderRadius: 20,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: theme.colors['tint-green'],
    },
    quietAvatarNested: { width: 28, height: 28, borderRadius: 14 },
    profileLine: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(1), maxWidth: '100%' },
    profilePortrait: { width: 16, height: 16, borderRadius: 8 },
    profileInitials: { fontSize: 9, lineHeight: 12 },
    presence: (color: 'green' | 'yellow') => ({
      position: 'absolute',
      right: -2,
      bottom: -2,
      width: 12,
      height: 12,
      borderRadius: 6,
      borderWidth: 2,
      borderColor: theme.colors.rail,
      backgroundColor: theme.colors[color],
    }),
    quietName: { flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: theme.spacing(1) },
    quietNestedName: { fontWeight: theme.fontWeight.regular },
    quietAgent: { ...text('sm', theme.colors.text), fontWeight: theme.fontWeight.medium },
    // The web Elegant rail's reading: failed red, waiting rose, paused blue, Po working jade, otherwise dim.
    quietStatus: (tone: StatusTone | 'waiting') => ({
      ...text(
        'sm',
        tone === 'failed'
          ? theme.colors.red
          : tone === 'waiting'
            ? theme.colors.magenta
            : tone === 'paused'
              ? theme.colors.blue
              : tone === 'running'
                ? theme.colors.green
                : theme.colors.dim,
      ),
      flexShrink: 1,
    }),
    quietAge: (waiting: boolean) => ({
      ...text('sm', waiting ? theme.colors.magenta : theme.colors.dim),
      // A read-only text input on web keeps a default width, so the reading hugs its right edge.
      textAlign: 'right' as const,
    }),
    quietGroupName: { ...text('sm', theme.colors.dim), fontWeight: theme.fontWeight.medium },
    visibilityHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(2),
      paddingVertical: theme.spacing(2),
    },
    visibilityRule: { flex: 1, borderTopWidth: 1, borderColor: theme.colors.border },
    quietHostRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(1.5),
      paddingBottom: theme.spacing(1),
    },
    // A reservation has no agent yet, so its mark sits on a neutral surface rather than Po's jade.
    quietSetupMark: { backgroundColor: theme.colors.panel },
    nested: { marginLeft: theme.spacing(5) },
    // A session's work lines up with its name rather than its portrait.
    work: (quiet: boolean) => ({ marginLeft: theme.spacing(quiet ? 5 : 2) }),
    workWithin: { marginLeft: theme.spacing(5) },
    workText: { flex: 1, minWidth: 0 },
    workLine: { flexDirection: 'row', alignItems: 'baseline', gap: theme.spacing(2) },
    workName: { flex: 1, minWidth: 0 },
    workStatus: { maxWidth: '45%', flexShrink: 0, textAlign: 'right' as const },
    workActive: { color: theme.colors.hi, fontWeight: theme.fontWeight.medium },
    // Spawned jobs hang from their parent job on one connector.
    workChild: { marginLeft: theme.spacing(3.5), paddingLeft: theme.spacing(4) },
    workElbow: {
      position: 'absolute',
      left: 0,
      top: 0,
      width: theme.spacing(3.5),
      height: 22,
      borderLeftWidth: 1,
      borderBottomWidth: 1,
      borderColor: theme.colors.border,
    },
    workRail: {
      position: 'absolute',
      left: 0,
      top: 0,
      bottom: 0,
      borderLeftWidth: 1,
      borderColor: theme.colors.border,
    },
    jobsToggle: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(1.5),
      minHeight: 44,
      paddingHorizontal: theme.spacing(1.5),
      borderRadius: theme.borderRadius.lg,
    },
    jobsSummary: text('sm', theme.colors.dim),
    job: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(2),
      minHeight: 44,
      paddingVertical: theme.spacing(1),
      paddingLeft: theme.spacing(1.5),
      borderRadius: theme.borderRadius.lg,
    },
    iconButton: {
      width: 44,
      height: 44,
      borderRadius: theme.borderRadius.lg,
      alignItems: 'center',
      justifyContent: 'center',
    },
    iconPressed: { backgroundColor: theme.colors.panel },
    cardHead: { flexDirection: 'row', alignItems: 'flex-start', gap: theme.spacing(2.5) },
    avatar: {
      // Small enough to share the status line, so the card stays two lines tall.
      width: 24,
      height: 24,
      borderRadius: 12,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: theme.colors['tint-green'],
    },
    // Rounds itself rather than clipping the frame, which would cut the presence dot off.
    avatarImage: { width: '100%', height: '100%', borderRadius: theme.borderRadius.full },
    initials: { ...text('xs', theme.colors.green), fontWeight: theme.fontWeight.semibold },
    nameBadge: { borderColor: theme.colors.bg },
    cardText: { flex: 1, minWidth: 0, gap: theme.spacing(1) },
    nameRow: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(1.5) },
    name: { ...text('base', theme.colors.hi), fontWeight: theme.fontWeight.semibold, flexShrink: 1 },
    detailRow: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
    // On a narrow phone the branch wraps under the status rather than being cut.
    statusRow: {
      flex: 1,
      minWidth: 0,
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      columnGap: theme.spacing(1.5),
      rowGap: 2,
    },
    status: (tone: StatusTone) => ({
      ...text(
        'sm',
        tone === 'failed'
          ? theme.colors.red
          : tone === 'paused'
            ? theme.colors.blue
            : tone === 'running'
              ? theme.colors.yellow
              : theme.colors.dim,
      ),
      flexShrink: 1,
    }),
    branchRow: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(1) },
    voiceRow: { flexDirection: 'row', alignItems: 'center', alignSelf: 'flex-start' },
    voiceChip: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(1) },
    voiceLabel: {
      fontFamily: sans,
      fontSize: theme.fontSize['2xs'],
      lineHeight: theme.lineHeight['2xs'],
      color: theme.colors.hi,
    },
    branch: { ...text('sm', theme.colors.dim), fontFamily: fontOf(theme.fontFamily.mono), flexShrink: 1 },
    modified: text('sm', theme.colors.yellow),
    age: { ...text('xs', theme.colors.dim), marginLeft: 'auto' },
    groupsRow: { flexDirection: 'row', alignItems: 'flex-start', gap: theme.spacing(1.5) },
    groups: { flex: 1, flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing(1) },
    // The cockpit's pending setup panel: indented, soft edge, panel fill.
    setup: {
      gap: theme.spacing(1),
      marginLeft: theme.spacing(4),
      padding: theme.spacing(3),
      borderRadius: theme.borderRadius.md,
      borderWidth: 1,
      borderColor: theme.colors['border-soft'],
      backgroundColor: theme.colors.panel,
    },
    setupStatus: (failed: boolean) => text('sm', failed ? theme.colors.red : theme.colors.dim),
    // The kebab's 44 point target sits inside the panel's padding rather than growing the row.
    setupHead: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2), marginVertical: -theme.spacing(2) },
    setupName: { flex: 1 },
    recovery: text('sm', theme.colors.dim),
    error: text('sm', theme.colors.red),
    pinnedSection: { paddingBottom: theme.spacing(3) },
    // Waiting on the person to update the app is a gentle ask, so it reads rose rather than red.
    updateRequired: text('sm', theme.colors.magenta),
  };
});
