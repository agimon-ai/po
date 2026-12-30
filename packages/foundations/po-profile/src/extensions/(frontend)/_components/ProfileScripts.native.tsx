import { useT } from '@agimon-ai/po-core/native';
import {
  Badge,
  Button,
  CodeBlock,
  EmptyState,
  FileIcon,
  fontOf,
  LoadingState,
  Panel,
} from '@agimon-ai/po-native-components';
import { Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type {} from '../../../types/unistyles.native';
import { scriptGroups, type ProfileScriptsProps } from './profileScriptsTypes';

/** The phone uses the same revision-pinned review contract as the web. */
export function ProfileScripts({
  scripts,
  loading,
  error,
  review,
  sourceLoading,
  sourceError,
  conflict,
  actionError,
  cleanupFailed,
  busy,
  onOpen,
  onClose,
  onRefresh,
  onRetrySource,
  onAction,
}: ProfileScriptsProps) {
  const t = useT();
  if (loading && !review) return <LoadingState label={t('profile.scripts.loadingScripts', 'Loading scripts')} />;
  if (error && !review)
    return (
      <EmptyState
        icon={<FileIcon />}
        tone="error"
        title={t('profile.scripts.couldNotLoadScripts', 'Could not load scripts')}
        description={t('profile.scripts.yourSavedScriptsHaveNotChanged', 'Your saved scripts have not changed.')}
        secondaryAction={
          onRefresh ? { label: t('profile.scripts.tryAgain', 'Try again'), onAction: onRefresh } : undefined
        }
      />
    );
  if (!scripts && !review) return null;
  const source = review?.source;
  const pending = source?.session !== undefined;
  const replacement = pending && review?.permanent !== undefined;
  const blocked = Boolean(busy || conflict || actionError || sourceLoading || sourceError || !onAction);
  return (
    <View style={styles.stack}>
      <Text style={styles.dim}>
        {t(
          'profile.scripts.scriptsSavedBySessionsStayPendingUntilYouReviewAndPromoteThemReadingCodeNeverRunsIt',
          'Scripts saved by sessions stay pending until you review and promote them. Reading code never runs it.',
        )}
      </Text>
      {cleanupFailed ? (
        <Text accessibilityLiveRegion="polite" style={styles.dim}>
          {t('profile.scripts.cleanupFailed', 'Promoted. The pending copy remains and can be discarded separately.')}
        </Text>
      ) : null}
      {source ? (
        <Panel style={styles.card}>
          <View style={styles.stack}>
            <Text style={styles.name}>{source.name}</Text>
            <Badge tone={pending ? 'magenta' : 'neutral'}>
              {pending ? t('profile.scripts.pending', 'Pending') : t('profile.scripts.permanent', 'Permanent')}
            </Badge>
            <Text style={styles.dim}>
              {pending
                ? t('profile.scripts.savedBySession', 'Saved by session {session}', { session: source.session ?? '' })
                : t(
                    'profile.scripts.availableToNewSessionsOnThisProfile',
                    'Available to new sessions on this profile.',
                  )}
            </Text>
          </View>
          {conflict ? (
            <View accessibilityLiveRegion="polite" style={styles.notice}>
              <Text style={styles.body}>
                {t(
                  'profile.scripts.thisScriptChangedSinceReviewNothingWasAppliedTheCodeBelowIsTheExactVersionYouReviewed',
                  'This script changed since review. Nothing was applied. The code below is the exact version you reviewed.',
                )}
              </Text>
              <Button variant="outline" disabled={Boolean(busy)} onPress={onRefresh}>
                {t('profile.scripts.refreshAndReviewAgain', 'Refresh and review again')}
              </Button>
            </View>
          ) : null}
          {actionError ? (
            <View accessibilityLiveRegion="polite" style={styles.notice}>
              <Text style={styles.body}>
                {t(
                  'profile.scripts.actionUnconfirmed',
                  'Could not confirm this action. Refresh and review again before retrying.',
                )}
              </Text>
              <Button variant="outline" disabled={Boolean(busy)} onPress={onRefresh}>
                {t('profile.scripts.refreshAndReviewAgain', 'Refresh and review again')}
              </Button>
            </View>
          ) : null}
          {replacement && review.permanent ? (
            <>
              <Text style={styles.title}>{t('profile.scripts.oldPermanent', 'Old · Permanent')}</Text>
              <CodeBlock text={review.permanent.code} language="ts" initialPage={Number.MAX_SAFE_INTEGER} />
              <Text style={styles.title}>{t('profile.scripts.newPending', 'New · Pending')}</Text>
            </>
          ) : (
            <Text style={styles.title}>{t('profile.scripts.fullSource', 'Full source')}</Text>
          )}
          <CodeBlock text={source.code} language="ts" initialPage={Number.MAX_SAFE_INTEGER} />
          <Text style={styles.dim}>
            {replacement
              ? t(
                  'profile.scripts.replacesThePermanentVersionForNewSessionsBothReviewedVersionsMustBeUnchanged',
                  'Replaces the permanent version for new sessions. Both reviewed versions must be unchanged.',
                )
              : pending
                ? t(
                    'profile.scripts.promoteMakesThisVersionAvailableToNewSessionsDiscardDeletesOnlyThisPendingCopy',
                    'Promote makes this version available to new sessions. Discard deletes only this pending copy.',
                  )
                : t(
                    'profile.scripts.removeStopsNewSessionsFromImportingThisPermanentScript',
                    'Remove stops new sessions from importing this permanent script.',
                  )}
          </Text>
          <View style={styles.stack} accessibilityState={{ busy: Boolean(busy) }}>
            {pending ? (
              <Button
                variant="primary"
                size="lg"
                disabled={blocked}
                loading={busy === 'promote'}
                loadingLabel={t('profile.scripts.promoting', 'Promoting…')}
                onPress={() => review && onAction?.('promote', review)}
              >
                {replacement
                  ? t('profile.scripts.replacePermanentScript', 'Replace permanent script')
                  : t('profile.scripts.promote', 'Promote')}
              </Button>
            ) : null}
            <Button
              variant="outline"
              size="lg"
              disabled={blocked}
              loading={busy === 'discard' || busy === 'remove'}
              loadingLabel={
                pending ? t('profile.scripts.discarding', 'Discarding…') : t('profile.scripts.removing', 'Removing…')
              }
              onPress={() => review && onAction?.(pending ? 'discard' : 'remove', review)}
            >
              <Text style={styles.error}>
                {pending ? t('profile.scripts.discard', 'Discard') : t('profile.scripts.remove', 'Remove')}
              </Text>
            </Button>
            {onClose ? (
              <Button variant="ghost" size="lg" disabled={Boolean(busy)} onPress={onClose}>
                {t('profile.scripts.closeSource', 'Close source')}
              </Button>
            ) : null}
          </View>
        </Panel>
      ) : null}
      {sourceLoading ? (
        <LoadingState label={t('profile.scripts.loadingFullSource', 'Loading full source')} size="compact" />
      ) : null}
      {sourceError ? (
        <EmptyState
          icon={<FileIcon />}
          tone="error"
          title={t('profile.scripts.couldNotLoadSource', 'Could not load source')}
          description={t('profile.scripts.noActionWasApplied', 'No action was applied.')}
          secondaryAction={
            onRetrySource ? { label: t('profile.scripts.tryAgain', 'Try again'), onAction: onRetrySource } : undefined
          }
        />
      ) : null}
      {scripts && scripts.permanent.length + scripts.pending.length === 0 ? (
        <EmptyState
          icon={<FileIcon />}
          title={t('profile.scripts.noScriptsSavedYet', 'No scripts saved yet')}
          description={t(
            'profile.scripts.scriptsASessionSavesWillAppearHereForYouToReviewNothingIsSharedUntilYouPromoteIt',
            'Scripts a session saves will appear here for you to review. Nothing is shared until you promote it.',
          )}
        />
      ) : scripts ? (
        scriptGroups(scripts, t).map((group) => (
          <View key={group.title} style={styles.stack}>
            <Text style={styles.title}>
              {group.title} ({group.scripts.length})
            </Text>
            <Text style={styles.dim}>{group.description}</Text>
            <Panel>
              {group.scripts.length ? (
                group.scripts.map((script) => (
                  <Pressable
                    key={`${script.session ?? 'permanent'}:${script.name}`}
                    accessibilityRole="button"
                    accessibilityLabel={t('profile.scripts.viewSourceFor', 'View source for {name}', {
                      name: script.name,
                    })}
                    accessibilityState={{ disabled: Boolean(busy) }}
                    disabled={Boolean(busy)}
                    onPress={() => onOpen?.(script)}
                    style={styles.row}
                  >
                    <Text style={styles.rowName}>{script.name}</Text>
                    <Text style={styles.dim}>{t('profile.scripts.viewSource', 'View source')}</Text>
                  </Pressable>
                ))
              ) : (
                <Text style={styles.empty}>
                  {t('profile.scripts.noPermanentScriptsYet', 'No permanent scripts yet.')}
                </Text>
              )}
            </Panel>
          </View>
        ))
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  stack: { gap: theme.spacing(3), minWidth: 0 },
  card: { padding: theme.spacing(4), gap: theme.spacing(4) },
  notice: {
    gap: theme.spacing(3),
    padding: theme.spacing(3),
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.md,
  },
  row: {
    minHeight: 52,
    padding: theme.spacing(4),
    gap: theme.spacing(2),
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: theme.colors['border-soft'],
  },
  rowName: { fontFamily: fontOf(theme.fontFamily.mono), fontSize: theme.fontSize.base, color: theme.colors.hi },
  name: { fontFamily: fontOf(theme.fontFamily.mono), fontSize: theme.fontSize.base, color: theme.colors.hi },
  title: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  body: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    color: theme.colors.text,
  },
  dim: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  error: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.base, color: theme.colors.red },
  empty: { padding: theme.spacing(4), fontSize: theme.fontSize.sm, color: theme.colors.dim },
}));
