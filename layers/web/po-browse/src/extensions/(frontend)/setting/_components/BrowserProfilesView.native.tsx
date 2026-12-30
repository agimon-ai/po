import { useLocale, useT } from '@agimon-ai/po-core/native';
import {
  AlertIcon,
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  fontOf,
  GlobeIcon,
  ListRow,
  LoadingState,
} from '@agimon-ai/po-native-components';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { BrowserProfilesViewProps } from '../../../../types/browserProfiles';
import type {} from '../../../../types/unistyles.native';

/**
 * The Browser profiles settings page on the phone: one row per saved profile, a
 * Delete per row, confirmed in a dialog. Rows are mapped, not virtualised: the
 * host page already scrolls and a person keeps a handful of profiles.
 */
export function BrowserProfilesView(props: Omit<BrowserProfilesViewProps, 'openMenu'>) {
  const t = useT();
  const locale = useLocale();
  const updated = new Intl.DateTimeFormat(locale, { dateStyle: 'medium' });
  const { profiles, loadError, deleteError, confirming, deleting } = props;
  return (
    <View testID="browser-profiles" style={styles.root}>
      <Text style={styles.heading} accessibilityRole="header">
        {t('browse.ui.browserProfiles', 'Browser profiles')}
      </Text>
      {deleteError ? (
        <View accessibilityRole="alert" style={styles.errorLine}>
          <AlertIcon size={16} color="red" />
          <Text style={styles.errorText}>{deleteError}</Text>
        </View>
      ) : null}
      {profiles === undefined && loadError ? (
        <EmptyState
          size="compact"
          tone="error"
          title={t('browse.ui.poCouldNotReadYourBrowserProfiles', 'Po could not read your browser profiles.')}
          description={loadError}
          secondaryAction={{ label: t('browse.ui.tryAgain', 'Try again'), onAction: () => props.onRetry?.() }}
        />
      ) : profiles === undefined ? (
        <LoadingState size="compact" rows={2} label={t('browse.ui.loadingProfiles', 'Loading profiles')} />
      ) : profiles.length === 0 ? (
        <EmptyState
          size="compact"
          title={t('browse.ui.noBrowserProfilesYet', 'No browser profiles yet')}
          description={t('browse.ui.poSavesOneWhenATaskSignsInToASite', 'Po saves one when a task signs in to a site.')}
        />
      ) : (
        <View>
          {loadError ? (
            <View accessibilityRole="alert" style={styles.errorLine}>
              <AlertIcon size={16} color="red" />
              <Text style={styles.errorText}>{loadError}</Text>
              <Button size="sm" variant="ghost" onPress={props.onRetry}>
                {t('browse.ui.tryAgain', 'Try again')}
              </Button>
            </View>
          ) : null}
          {profiles.map((profile) => (
            <ListRow
              key={profile.name}
              leading={<GlobeIcon size={18} color="dim" />}
              title={profile.name}
              description={
                deleting === profile.name
                  ? t('browse.ui.deletingProgress', 'Deleting…')
                  : profile.lastUsedAt
                    ? t('browse.profile.lastUsed', 'Last used {date}', {
                        date: updated.format(new Date(profile.lastUsedAt)),
                      })
                    : t('browse.profile.updated', 'Updated {date}', {
                        date: updated.format(new Date(profile.updatedAt)),
                      })
              }
              trailing={
                <Button
                  size="sm"
                  variant="danger-outline"
                  disabled={deleting !== undefined}
                  accessibilityLabel={t('browse.ui.deleteNameQuestion', 'Delete {name}?', { name: profile.name })}
                  onPress={() => props.onAskDelete?.(profile.name)}
                >
                  {t('browse.ui.delete', 'Delete')}
                </Button>
              }
            />
          ))}
        </View>
      )}
      <Dialog open={confirming !== undefined} onOpenChange={(open) => (open ? undefined : props.onCancelDelete?.())}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('browse.ui.deleteNameQuestion', 'Delete {name}?', { name: confirming ?? '' })}</DialogTitle>
          </DialogHeader>
          <DialogBody>
            <DialogDescription>
              {t(
                'browse.ui.itsSavedSignInsCookiesAndFingerprintAreRemovedPoSignsInAgainTheNextTimeATaskNeedsIt',
                'Its saved sign-ins, cookies and fingerprint are removed. Po signs in again the next time a task needs it.',
              )}
            </DialogDescription>
          </DialogBody>
          <DialogFooter>
            <Button onPress={props.onCancelDelete}>{t('browse.ui.keepProfile', 'Keep profile')}</Button>
            <Button
              variant="danger-outline"
              disabled={deleting !== undefined}
              onPress={() => (confirming === undefined ? undefined : props.onConfirmDelete?.(confirming))}
            >
              {t('browse.ui.deleteProfile', 'Delete profile')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  root: { gap: theme.spacing(3) },
  heading: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    fontWeight: '600',
    color: theme.colors.hi,
  },
  errorLine: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  errorText: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    color: theme.colors.text,
    flexShrink: 1,
  },
}));
