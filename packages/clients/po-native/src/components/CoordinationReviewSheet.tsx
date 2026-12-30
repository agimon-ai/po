import { useT } from '@agimon-ai/po-core/native';
import {
  Button,
  fontOf,
  InfoStrip,
  ListRow,
  LoadingState,
  Sheet,
  SheetBody,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@agimon-ai/po-native-components';
import { type ComponentRef, useEffect, useMemo, useRef, useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { type Review, type ReviewAction, reviewChange } from '../app/orgChart';
import { bindCoordinationReview } from '../services/hostActions';

export function CoordinationReviewSheet({
  hostId,
  hostName,
  workspaceName,
  workspaceNames,
  review,
  writable,
  initialOpen,
  refresh,
}: {
  hostId: string;
  hostName: string;
  workspaceName: string;
  workspaceNames: ReadonlyMap<string, string>;
  review: Review;
  writable: boolean;
  initialOpen: boolean;
  refresh: () => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(initialOpen);
  const [clearToken, setClearToken] = useState<string>();
  const clear = clearToken !== undefined;
  const clearChanged = clear && clearToken !== review.reviewToken;
  const [busy, setBusy] = useState(false);
  const [blockedToken, setBlockedToken] = useState<string>();
  const [message, setMessage] = useState<string>();
  const pending = useRef<AbortController | null>(null);
  const trigger = useRef<ComponentRef<typeof View>>(null);
  const clearTrigger = useRef<ComponentRef<typeof View>>(null);
  useEffect(() => () => pending.current?.abort(), []);
  const blocked = blockedToken === review.reviewToken;
  const sendReview = useMemo(
    () => bindCoordinationReview(hostId, review.coordinatorWorkspaceId),
    [hostId, review.coordinatorWorkspaceId, review.reviewToken],
  );
  const submit = async (action: ReviewAction) => {
    const change = writable && !blocked && reviewChange(review, action, clearToken);
    if (!change || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setMessage(undefined);
    try {
      if (!sendReview) throw new Error('Review binding unavailable.');
      const response = await sendReview({ ...change, signal: controller.signal });
      if (controller.signal.aborted) return;
      if (response.ok) {
        setOpen(false);
        setClearToken(undefined);
        setMessage(
          action === 'clear'
            ? t('native.orgChart.cleared', 'Repository approval cleared.')
            : t('native.orgChart.updated', 'Repository approval updated.'),
        );
      } else {
        setBlockedToken(review.reviewToken);
        setClearToken(undefined);
        setMessage(
          response.status === 412 || response.status === 409
            ? t('native.orgChart.changed', 'The proposal changed. Review the refreshed outcome before deciding.')
            : t(
                'native.orgChart.notAccepted',
                'The host did not accept the change. Check the current approval before trying again.',
              ),
        );
      }
      refresh();
    } catch {
      if (!controller.signal.aborted) {
        setBlockedToken(review.reviewToken);
        setMessage(
          t(
            'native.orgChart.unknownResult',
            'Could not confirm the change. Check the current approval before trying again.',
          ),
        );
        refresh();
      }
    } finally {
      if (!controller.signal.aborted) {
        pending.current = null;
        setBusy(false);
      }
    }
  };
  const ids = clear ? review.pinnedMemberIds : [...new Set([...review.proposedMemberIds, ...review.pinnedMemberIds])];
  const outcomes = clear ? review.clearPreview : review.approvePreview;
  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        if (!busy) {
          setOpen(next);
          if (!next) setClearToken(undefined);
        }
      }}
    >
      <Button
        {...{ ref: trigger }}
        size="card"
        variant="link"
        onPress={() => {
          setOpen(true);
          refresh();
        }}
      >
        {t('native.orgChart.reviewChange', 'Review change on {hostName}', { hostName })}
      </Button>
      {!open && message && <InfoStrip message={message} />}
      <SheetContent snapPoints={['88%']} onDismiss={() => trigger.current?.focus()}>
        <SheetHeader>
          <SheetTitle>
            {clear
              ? t('native.orgChart.confirmClear', 'Clear repository approval?')
              : t('native.orgChart.review', 'Review repository coordination')}
          </SheetTitle>
        </SheetHeader>
        <SheetBody style={styles.body}>
          <SheetDescription>
            {t('native.orgChart.reviewContext', '{hostName} · {workspaceName} coordinator', {
              hostName,
              workspaceName,
            })}
          </SheetDescription>
          <Text style={styles.mono}>{review.root}</Text>
          <Text style={styles.mono}>{review.coordinatorWorkspaceId}</Text>
          {message && <InfoStrip message={message} />}
          {clearChanged && (
            <InfoStrip
              message={t(
                'native.orgChart.clearChanged',
                'The saved approval changed. Go back and review it again before clearing.',
              )}
            />
          )}
          {!writable && (
            <InfoStrip
              message={t(
                'native.orgChart.readOnlyTrusted',
                'Read only. Changing approval requires a trusted connection to this computer.',
              )}
            />
          )}
          {!clear && review.unresolvedError && <InfoStrip message={review.unresolvedError} />}
          {!clear && review.unavailableWorkspaceIds.length > 0 && (
            <InfoStrip
              message={t('native.orgChart.unavailableMembers', 'Unavailable workspaces: {ids}', {
                ids: review.unavailableWorkspaceIds.join(', '),
              })}
            />
          )}
          <SheetDescription>
            {clear
              ? t(
                  'native.orgChart.clearDetail',
                  'Clearing approval changes reporting only. It does not delete workspaces or restart sessions.',
                )
              : t(
                  'native.orgChart.approveDetail',
                  'Review the exact workspace changes and their expected reporting after approval.',
                )}
          </SheetDescription>
          {[...new Set([...ids, ...outcomes.map(({ workspaceId }) => workspaceId)])].map((id) => {
            const saved = review.pinnedMemberIds.includes(id);
            const proposed = review.proposedMemberIds.includes(id);
            const label = clear
              ? saved
                ? t('native.orgChart.savedMember', 'Saved member')
                : t('native.orgChart.affectedWorkspace', 'Affected workspace')
              : proposed
                ? saved
                  ? t('native.orgChart.retained', 'Retained')
                  : t('native.orgChart.added', 'Added')
                : saved
                  ? t('native.orgChart.removed', 'Removed')
                  : t('native.orgChart.affectedWorkspace', 'Affected workspace');
            const outcome = outcomes.find(({ workspaceId }) => workspaceId === id);
            const detail =
              outcome?.status === 'suspended'
                ? t('native.orgChart.memberPaused', 'Reporting for {member} is paused. Home has not taken over.', {
                    member: workspaceNames.get(id) ?? id,
                  })
                : outcome?.status === 'implicit-home'
                  ? t('native.orgChart.memberReportsHome', '{member} reports to Home.', {
                      member: workspaceNames.get(id) ?? id,
                    })
                  : outcome?.status === 'active'
                    ? outcome.coordinatorWorkspaceId
                      ? t('native.orgChart.memberReportsTo', '{member} reports to {coordinator}.', {
                          member: workspaceNames.get(id) ?? id,
                          coordinator:
                            workspaceNames.get(outcome.coordinatorWorkspaceId) ?? outcome.coordinatorWorkspaceId,
                        })
                      : t('native.orgChart.reportingActive', 'Reporting is active.')
                    : t('native.orgChart.noPreview', 'No reporting preview available.');
            return (
              <ListRow
                key={id}
                title={
                  <View>
                    <Text style={styles.label}>{label}</Text>
                    <Text style={styles.mono}>{id}</Text>
                  </View>
                }
                description={<SheetDescription>{detail}</SheetDescription>}
              />
            );
          })}
          {busy ? (
            <LoadingState label={t('native.orgChart.saving', 'Saving repository approval')} />
          ) : clear ? (
            <>
              {writable && review.permittedActions.clear && (
                <Button
                  size="card"
                  variant="danger-outline"
                  disabled={blocked || clearChanged}
                  onPress={() => void submit('clear')}
                >
                  {t('native.orgChart.clear', 'Clear repository approval')}
                </Button>
              )}
              <Button
                size="card"
                variant="ghost"
                onPress={() => {
                  setClearToken(undefined);
                  requestAnimationFrame(() => clearTrigger.current?.focus());
                }}
              >
                {t('native.orgChart.cancel', 'Cancel')}
              </Button>
            </>
          ) : (
            <>
              {writable && (
                <Button
                  size="card"
                  variant="primary"
                  disabled={blocked || !review.permittedActions.approve}
                  onPress={() => void submit('approve')}
                >
                  {t('native.orgChart.approveMembers', 'Approve these {count} workspaces', {
                    count: review.proposedMemberIds.length,
                  })}
                </Button>
              )}
              {writable && review.permittedActions.clear && (
                <Button
                  {...{ ref: clearTrigger }}
                  size="card"
                  disabled={blocked}
                  onPress={() => setClearToken(review.reviewToken)}
                >
                  {t('native.orgChart.clear', 'Clear repository approval')}
                </Button>
              )}
              {blocked && (
                <Button size="card" onPress={refresh}>
                  {t('native.orgChart.refresh', 'Refresh diff')}
                </Button>
              )}
              <SheetClose size="card" variant="ghost">
                {t('native.orgChart.dismiss', 'Not now')}
              </SheetClose>
            </>
          )}
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}

const styles = StyleSheet.create((theme) => ({
  body: { gap: theme.spacing(3) },
  label: {
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.semibold,
  },
  mono: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
}));
