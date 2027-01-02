import type { AssistantActionRef } from '@agimon-ai/po-core/apiContracts';
import { useT } from '@agimon-ai/po-core/native';
import {
  AgentAvatar,
  Badge,
  Button,
  fontOf,
  InfoStrip,
  Panel,
  SegmentedControl,
  Sheet,
  SheetBody,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  StatusBadge,
  Textarea,
} from '@agimon-ai/po-native-components';
import { type ReactNode, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { progressCoverage, resultText } from './OrgChartTree';
import { type OrgInspectorTarget, type OrgPeer, progressRequests } from './orgTreeModel';

export interface DecisionBoundaryState {
  text?: string;
  author?: 'owner' | 'member';
  /** Live, writable, and token present. */
  editable: boolean;
}

export type SaveBoundary = (next: string | null) => Promise<{ error?: string } | void>;

export interface DecisionControlSheetProps {
  openActionTarget?: (ref: AssistantActionRef) => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  target?: OrgInspectorTarget;
  /** Plain reason the controls are read only, such as an offline host. */
  readOnlyReason?: string;
  boundary?: DecisionBoundaryState;
  onSaveBoundary?: SaveBoundary;
  /** Whether a fresh token exists to restore a cleared boundary. */
  undoReady?: boolean;
  onRefresh?: () => void;
  onPivot: (id: string) => void;
  onOpenSession?: () => void;
  onOpenWorkspace?: () => void;
  onWake?: () => void;
  onReview?: () => void;
  /** Story only: start in the Clear confirmation. */
  initialConfirmClear?: boolean;
  /** Extra live controls such as delegation authority or seat review. */
  children?: ReactNode;
}

/** Bottom sheet Decision Control inspector. Props driven; the screen supplies live data and actions. */
export function DecisionControlSheet(props: DecisionControlSheetProps) {
  const { open, onOpenChange, target } = props;
  return (
    <Sheet open={open && target !== undefined} onOpenChange={onOpenChange}>
      <SheetContent snapPoints={['85%']}>
        {target ? <InspectorBody key={target.id} {...props} target={target} /> : null}
      </SheetContent>
    </Sheet>
  );
}

function InspectorBody({
  target,
  openActionTarget,
  readOnlyReason,
  boundary,
  onSaveBoundary,
  undoReady = false,
  onRefresh,
  onPivot,
  onOpenSession,
  onOpenWorkspace,
  onWake,
  onReview,
  initialConfirmClear = false,
  children,
}: DecisionControlSheetProps & { target: OrgInspectorTarget }) {
  const t = useT();
  const [period, setPeriod] = useState('today');
  const { progress, result } = target;
  const requests = progressRequests(progress);
  const window = period === 'today' ? progress?.today : progress?.thisWeek;
  const needsNumber = progress?.outstanding.actionRefs.some((ref) => ref.kind === 'measurement_unavailable');
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(boundary?.text ?? '');
  const [confirmClear, setConfirmClear] = useState(initialConfirmClear);
  const [cleared, setCleared] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const member = target.kind === 'member';
  const role = member
    ? t('native.orgChart.memberAssistant', 'Assistant')
    : target.kind === 'home'
      ? t('native.orgChart.homeSeat', 'Home coordinator')
      : t('native.orgChart.coordinatorRole', 'Coordinator');
  const editable = !member && target.kind === 'coordinator' && boundary?.editable === true && !readOnlyReason;
  const save = async (next: string | null, after?: () => void) => {
    if (!onSaveBoundary || busy) return;
    setBusy(true);
    setError(undefined);
    const result = await onSaveBoundary(next);
    setBusy(false);
    if (result && result.error) {
      setError(result.error);
      return;
    }
    after?.();
  };
  const peers = (label: string, list: readonly OrgPeer[]) =>
    list.length === 0 ? null : (
      <View style={styles.group}>
        <Text style={styles.label}>{label}</Text>
        <View style={styles.chips}>
          {list.map((peer) => (
            <Pressable
              key={peer.id}
              accessibilityRole="button"
              accessibilityLabel={t('native.orgChart.pivotTo', 'Show {name}', { name: peer.name })}
              onPress={() => onPivot(peer.id)}
              style={({ pressed }) => [styles.chip, pressed && styles.pressed]}
            >
              <AgentAvatar
                name={peer.name}
                size="sm"
                assistant
                coordinator={peer.kind !== 'assistant'}
                dormant={peer.dormant === true}
              />
              <Text numberOfLines={1} style={styles.chipText}>
                {peer.kind === 'home' ? t('native.orgChart.homeSeat', 'Home coordinator') : peer.name}
              </Text>
            </Pressable>
          ))}
        </View>
      </View>
    );
  return (
    <>
      <SheetHeader>
        <View style={styles.identity}>
          <AgentAvatar
            name={target.name}
            size="xl"
            assistant={!target.unassigned}
            coordinator={!member && !target.unassigned}
            dormant={target.dormant}
          />
          <View style={styles.text}>
            <SheetTitle>{target.name}</SheetTitle>
            <View style={styles.badges}>
              <Badge size="xs" tone="green">
                {role}
              </Badge>
              {target.unassigned ? (
                <StatusBadge size="xs">{t('native.orgChart.unassigned', 'Unassigned')}</StatusBadge>
              ) : (
                <StatusBadge size="xs" tone={target.dormant ? 'running' : 'ok'}>
                  {target.dormant ? t('native.orgChart.dormant', 'Dormant') : t('native.orgChart.live', 'Live')}
                </StatusBadge>
              )}
            </View>
            <SheetDescription>
              {target.workspaceName ? target.workspaceName + ' · ' + target.hostName : target.hostName}
            </SheetDescription>
          </View>
        </View>
      </SheetHeader>
      <SheetBody style={styles.body}>
        {progress && window && (
          <Panel>
            <View style={progressStyles.stack}>
              <Text style={progressStyles.title} accessibilityRole="header">
                {[target.name, target.role ?? target.workspaceName].filter(Boolean).join(' · ')}
              </Text>
              {requests.map((request, index) => (
                <View key={[request.kind, request.id].join(':')} style={progressStyles.ask}>
                  <Text style={progressStyles.title}>{request.title}</Text>
                  <Text style={progressStyles.body}>
                    {[
                      ...(request.details ?? []).map(({ label, value }) => `${label}: ${value}`),
                      t('native.orgChart.revision', 'Revision {revision}', { revision: request.expectedRevision }),
                    ].join(' · ')}
                  </Text>
                  {openActionTarget && (
                    <Button
                      style={progressStyles.review}
                      variant={index === 0 ? 'primary' : 'outline'}
                      onPress={() => openActionTarget(request)}
                    >
                      {t('native.orgChart.reviewRequest', 'Review request')}
                    </Button>
                  )}
                </View>
              ))}
              {progress.coverage !== 'complete' && (
                <Text style={progressStyles.body}>{progressCoverage(progress.coverage, t)}</Text>
              )}
              {progress.coverage !== 'unavailable' && (
                <>
                  <SegmentedControl
                    accessibilityLabel={t('native.orgChart.period', 'Progress period')}
                    options={[
                      { value: 'today', label: t('native.orgChart.today', 'Today') },
                      { value: 'week', label: t('native.orgChart.week', 'This week') },
                    ]}
                    value={period}
                    onValueChange={setPeriod}
                    style={{ minHeight: 44 }}
                  />
                  <View accessibilityLiveRegion="polite" style={progressStyles.row}>
                    <View>
                      <Text style={progressStyles.body}>{t('native.orgChart.completed', 'Completed tasks')}</Text>
                      <Text style={progressStyles.heading}>{window.completedTasks}</Text>
                    </View>
                    <View>
                      <Text style={progressStyles.body}>{t('native.orgChart.credits', 'Routine credits')}</Text>
                      <Text style={progressStyles.heading}>{window.verifiedRoutineCredits}</Text>
                    </View>
                  </View>
                  <Text style={progressStyles.body}>
                    {t('native.orgChart.outstanding', '{active} in progress · {waiting} awaiting return', {
                      active: progress.outstanding.inProgress,
                      waiting: progress.outstanding.awaitingReturn,
                    })}
                  </Text>
                </>
              )}
            </View>
          </Panel>
        )}
        {(result || needsNumber) && (
          <View style={styles.group}>
            <Text style={progressStyles.title} accessibilityRole="header">
              {[t('native.orgChart.objective', 'Objective'), result?.objective?.measure].filter(Boolean).join(' · ')}
            </Text>
            <Text style={progressStyles.body}>
              {resultText(result, t) ?? t('native.orgChart.healthUnknown', 'Needs a number')}
            </Text>
          </View>
        )}
        {readOnlyReason ? <InfoStrip message={readOnlyReason} /> : null}
        <View style={styles.actions}>
          {onOpenSession && target.sessionId ? (
            <Button
              size="card"
              variant={requests.length > 0 && openActionTarget ? 'outline' : 'primary'}
              onPress={onOpenSession}
            >
              {t('native.orgChart.openAssistant', 'Open assistant session')}
            </Button>
          ) : null}
          {onOpenWorkspace && target.workspaceId ? (
            <Button size="card" variant="outline" onPress={onOpenWorkspace}>
              {t('native.orgChart.openWorkspace', 'Open workspace')}
            </Button>
          ) : null}
          {onWake && target.dormant && !readOnlyReason ? (
            <Button size="card" variant="outline" onPress={onWake}>
              {t('native.orgChart.wake', 'Wake {name}', { name: target.name })}
            </Button>
          ) : null}
        </View>
        {target.reportsTo ? peers(t('native.orgChart.reportsTo', 'Reports to'), [target.reportsTo]) : null}
        {peers(t('native.orgChart.coordinates', 'Coordinates'), target.coordinates)}
        {peers(t('native.orgChart.workspaceAssistants', 'Workspace assistants'), target.workspaceAssistants)}
        {target.pendingReviewCount > 0 ? (
          <View style={styles.review}>
            <Text style={styles.reviewText}>
              {t('native.orgChart.reviewPending', '{count} coordination review pending', {
                count: target.pendingReviewCount,
              })}
            </Text>
            {onReview ? (
              <Button size="card" variant="outline" onPress={onReview}>
                {t('native.orgChart.reviewOpen', 'Review')}
              </Button>
            ) : null}
          </View>
        ) : null}
        {target.kind !== 'home' ? (
          <View style={styles.group}>
            <Text style={styles.label}>
              {t('native.orgChart.decisionBoundary', 'Decision boundary')}
              {boundary?.author === 'owner'
                ? ' · ' + t('native.orgChart.setByOwner', 'Set by owner')
                : boundary?.author === 'member'
                  ? ' · ' + t('native.orgChart.setByMember', 'Set by member coordinator')
                  : ''}
            </Text>
            {member && target.appliesFrom ? (
              <>
                <Text style={styles.copy}>{boundary?.text ?? t('native.orgChart.noDecisionBoundary', 'Not set')}</Text>
                <Text style={styles.meta}>
                  {t('native.orgChart.appliesFrom', 'Applies from {workspace}', { workspace: target.appliesFrom.name })}
                </Text>
                <Button size="card" variant="ghost" onPress={() => onPivot(target.appliesFrom!.id)}>
                  {t('native.orgChart.jumpToCoordinator', 'Jump to {workspace} coordinator', {
                    workspace: target.appliesFrom.name,
                  })}
                </Button>
              </>
            ) : editing ? (
              <>
                <Textarea
                  rows={4}
                  maxLength={2000}
                  disabled={busy}
                  value={draft}
                  onChangeText={setDraft}
                  accessibilityLabel={t('native.orgChart.decisionBoundary', 'Decision boundary')}
                  placeholder={t(
                    'native.orgChart.decisionBoundaryPlaceholder',
                    'Describe what this workspace can decide autonomously vs escalate to its supervisor.',
                  )}
                />
                <View style={styles.actionsRow}>
                  <Button
                    variant="primary"
                    loading={busy}
                    onPress={() => void save(draft.trim() || null, () => setEditing(false))}
                  >
                    {t('native.orgChart.saveBoundary', 'Save boundary')}
                  </Button>
                  <Button variant="ghost" disabled={busy} onPress={() => setEditing(false)}>
                    {t('native.common.cancel', 'Cancel')}
                  </Button>
                </View>
              </>
            ) : confirmClear ? (
              <View style={styles.confirm}>
                <Text style={styles.copy}>{t('native.orgChart.clearConfirm', 'Clear this decision boundary?')}</Text>
                <Text style={styles.meta}>{boundary?.text}</Text>
                <View style={styles.actionsRow}>
                  <Button
                    variant="danger"
                    loading={busy}
                    onPress={() =>
                      void save(null, () => {
                        setCleared(boundary?.text);
                        setConfirmClear(false);
                      })
                    }
                  >
                    {t('native.orgChart.clearBoundary', 'Clear')}
                  </Button>
                  <Button variant="ghost" disabled={busy} onPress={() => setConfirmClear(false)}>
                    {t('native.common.cancel', 'Cancel')}
                  </Button>
                </View>
              </View>
            ) : (
              <>
                <Text style={styles.copy}>{boundary?.text ?? t('native.orgChart.noDecisionBoundary', 'Not set')}</Text>
                {cleared !== undefined ? (
                  <View accessibilityRole="summary" accessibilityLiveRegion="polite" style={styles.undo}>
                    <Text style={styles.copy}>
                      {t('native.orgChart.boundaryCleared', 'Decision boundary cleared.')}
                    </Text>
                    {undoReady ? (
                      <Button
                        size="sm"
                        variant="outline"
                        loading={busy}
                        onPress={() => void save(cleared, () => setCleared(undefined))}
                      >
                        {t('native.orgChart.undo', 'Undo')}
                      </Button>
                    ) : (
                      <>
                        <Text style={styles.meta}>
                          {t('native.orgChart.undoRefresh', 'Refresh to restore the previous boundary')}
                        </Text>
                        {onRefresh ? (
                          <Button size="sm" variant="outline" onPress={onRefresh}>
                            {t('native.orgChart.refreshTopology', 'Refresh topology')}
                          </Button>
                        ) : null}
                      </>
                    )}
                  </View>
                ) : null}
                {editable ? (
                  <View style={styles.actionsRow}>
                    <Button
                      variant="outline"
                      onPress={() => {
                        setDraft(boundary?.text ?? '');
                        setCleared(undefined);
                        setEditing(true);
                      }}
                    >
                      {t('native.orgChart.editBoundary', 'Edit')}
                    </Button>
                    {boundary?.text ? (
                      <Button variant="ghost" onPress={() => setConfirmClear(true)}>
                        {t('native.orgChart.clearBoundary', 'Clear')}
                      </Button>
                    ) : null}
                  </View>
                ) : null}
              </>
            )}
            {error ? <InfoStrip message={error} /> : null}
          </View>
        ) : null}
        {children}
        <SheetClose size="card" variant="ghost">
          {t('native.common.close', 'Close')}
        </SheetClose>
      </SheetBody>
    </>
  );
}

const styles = StyleSheet.create((theme) => {
  const text = (size: 'xs' | 'sm', color: 'dim' | 'text' | 'magenta') => ({
    color: theme.colors[color],
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize[size],
    lineHeight: theme.lineHeight[size],
  });
  return {
    identity: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(3) },
    text: { flex: 1, minWidth: 0, gap: theme.spacing(1) },
    badges: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing(1) },
    body: { gap: theme.spacing(4) },
    actions: { gap: theme.spacing(2) },
    actionsRow: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing(2) },
    group: { gap: theme.spacing(2) },
    label: { ...text('xs', 'dim'), fontWeight: theme.fontWeight.semibold, textTransform: 'uppercase' },
    chips: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing(2) },
    chip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(2),
      minHeight: 44,
      maxWidth: '100%',
      paddingHorizontal: theme.spacing(3),
      borderWidth: 1,
      borderColor: theme.colors['border-soft'],
      borderRadius: theme.borderRadius.full,
      backgroundColor: theme.colors.panel,
    },
    chipText: { ...text('sm', 'text'), flexShrink: 1 },
    pressed: { opacity: 0.8 },
    review: {
      gap: theme.spacing(2),
      padding: theme.spacing(3),
      borderWidth: 1,
      borderColor: theme.colors['edge-magenta'],
      borderRadius: theme.borderRadius.lg,
      backgroundColor: theme.colors['tint-magenta'],
    },
    reviewText: { ...text('sm', 'magenta'), fontWeight: theme.fontWeight.semibold },
    confirm: { gap: theme.spacing(2) },
    undo: {
      gap: theme.spacing(2),
      padding: theme.spacing(3),
      borderWidth: 1,
      borderColor: theme.colors['border-soft'],
      borderRadius: theme.borderRadius.lg,
    },
    copy: text('sm', 'text'),
    meta: text('xs', 'dim'),
  };
});

const progressStyles = StyleSheet.create((theme) => ({
  stack: { padding: theme.spacing(4), gap: theme.spacing(3) },
  row: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: theme.spacing(2),
  },
  ask: {
    backgroundColor: theme.colors['tint-magenta'],
    padding: theme.spacing(3),
    gap: theme.spacing(2),
    borderRadius: theme.spacing(3),
  },
  review: { minHeight: 44 },
  heading: {
    fontFamily: fontOf(theme.fontFamily.sans),
    color: theme.colors.hi,
    fontSize: theme.fontSize['2xl'],
    fontWeight: theme.fontWeight.semibold,
  },
  title: {
    fontFamily: fontOf(theme.fontFamily.sans),
    color: theme.colors.hi,
    fontSize: theme.fontSize.lg,
    fontWeight: theme.fontWeight.semibold,
  },
  body: {
    fontFamily: fontOf(theme.fontFamily.sans),
    color: theme.colors.text,
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeightRelaxed.base,
  },
}));
