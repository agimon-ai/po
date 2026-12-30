import { t } from '@agimon-ai/po-core/native';
import {
  Button,
  fontOf,
  Label,
  Select,
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  Spinner,
} from '@agimon-ai/po-native-components';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

export type SharingState = 'ready' | 'empty' | 'loading' | 'saving' | 'failure' | 'viewer' | 'inherited';
export type Permission = 'view' | 'interact' | 'none';
export interface SharingPerson {
  id: string;
  name: string;
  email: string;
}
export interface SessionSharingViewProps {
  open: boolean;
  state: SharingState;
  visibility: 'private' | 'team';
  grants: Record<string, Permission>;
  teammates: readonly SharingPerson[];
  owner: { name: string; email: string };
  description: string;
  teamName: string;
  inheritedName?: string;
  error?: string;
  canSave: boolean;
  onVisibility: (value: 'private' | 'team') => void;
  onGrant: (id: string, permission: Permission) => void;
  onSave: () => void;
  onClose: () => void;
  onRetry?: () => void;
}

/** Approved composition shared by deterministic stories and the live native container. */
export function SessionSharingView({
  open,
  state,
  visibility,
  grants,
  teammates,
  owner,
  description,
  teamName,
  inheritedName,
  error,
  canSave,
  onVisibility,
  onGrant,
  onSave,
  onClose,
  onRetry,
}: SessionSharingViewProps) {
  const readOnly = state === 'viewer' || state === 'inherited';
  const busy = state === 'loading' || state === 'saving';
  return (
    <Sheet open={open} onOpenChange={(next) => !next && onClose()}>
      <SheetContent
        footer={
          <SheetFooter>
            {!readOnly ? (
              <Button
                variant="primary"
                size="lg"
                disabled={busy || !canSave}
                loading={state === 'saving'}
                loadingLabel={t('native.sharing.saving', 'Saving sharing')}
                onPress={onSave}
              >
                {t('native.sharing.save', 'Save changes')}
              </Button>
            ) : null}
            <Button variant="ghost" size="lg" onPress={onClose}>
              {readOnly ? t('native.common.close', 'Close') : t('native.common.cancel', 'Cancel')}
            </Button>
          </SheetFooter>
        }
      >
        <SheetHeader closeLabel={t('native.sharing.close', 'Close sharing')}>
          <SheetTitle>{t('native.sharing.title', 'Share session')}</SheetTitle>
        </SheetHeader>
        <SheetBody style={styles.body}>
          <SheetDescription>
            {description}
            {'\n'}
            {teamName}
          </SheetDescription>
          <Text style={styles.helper}>
            {t(
              'native.sharing.privateNote',
              'Private means hidden in Po, not isolated files or processes on this shared computer.',
            )}
          </Text>
          {state === 'loading' ? (
            <View style={styles.row}>
              <Spinner />
              <Text style={styles.helper} accessibilityLiveRegion="polite">
                {t('native.sharing.reading', 'Reading sharing permissions')}
              </Text>
            </View>
          ) : (
            <>
              {state === 'inherited' ? (
                <Text style={styles.helper}>
                  {t(
                    'native.sharing.inherited',
                    'This child uses the sharing permissions of {name}. Change sharing on the parent session.',
                    { name: inheritedName ?? '' },
                  )}
                </Text>
              ) : null}
              <View style={styles.group}>
                <Label>{t('native.sharing.whoCanView', 'Who can view')}</Label>
                <Select
                  title={t('native.sharing.whoCanView', 'Who can view')}
                  value={visibility}
                  disabled={readOnly || busy}
                  onValueChange={(value) => onVisibility(value as 'private' | 'team')}
                  options={[
                    {
                      value: 'private',
                      label: t('native.sharing.private', 'Private'),
                      detail: t(
                        'native.sharing.privateDetail',
                        'Only you and the people you add can view. Nothing is public.',
                      ),
                    },
                    {
                      value: 'team',
                      label: t('native.sharing.teamCanView', 'Team can view'),
                      detail: t('native.sharing.teamDetail', 'Everyone in {team} can view.', { team: teamName }),
                    },
                  ]}
                />
                <Text style={styles.helper}>
                  {visibility === 'team'
                    ? t(
                        'native.sharing.teamHelper',
                        'Everyone in {team} can view. Only people marked Can interact can prompt, stop or run.',
                        { team: teamName },
                      )
                    : t('native.sharing.privateDetail', 'Only you and the people you add can view. Nothing is public.')}
                </Text>
              </View>
              <View style={styles.group}>
                <Text style={styles.heading}>{t('native.sharing.peopleWithAccess', 'People with access')}</Text>
                <View style={styles.row}>
                  <View style={styles.person}>
                    <Text style={styles.name}>{owner.name}</Text>
                    <Text style={styles.helper}>{owner.email}</Text>
                  </View>
                  <Text style={styles.helper}>{t('native.sharing.owner', 'Owner')}</Text>
                </View>
                {teammates.length === 0 ? (
                  error ? null : (
                    <Text style={styles.helper}>
                      {t('native.sharing.noMembers', 'No other members in {team} yet.', { team: teamName })}
                    </Text>
                  )
                ) : (
                  teammates
                    .filter((person) => person.id in grants)
                    .map((person) => (
                      <View key={person.id} style={styles.row}>
                        <View style={styles.person}>
                          <Text style={styles.name}>{person.name}</Text>
                          <Text style={styles.helper}>{person.email}</Text>
                        </View>
                        <Select
                          title={t('native.sharing.accessFor', 'Access for {name}', { name: person.name })}
                          value={grants[person.id]}
                          disabled={readOnly || busy}
                          onValueChange={(value) => onGrant(person.id, value as Permission)}
                          options={[
                            { value: 'view', label: t('native.sharing.canView', 'Can view') },
                            {
                              value: 'interact',
                              label: t('native.sharing.canInteract', 'Can interact'),
                              detail: t('native.sharing.canInteractDetail', 'Can prompt, stop and run this session.'),
                            },
                            {
                              value: 'none',
                              label:
                                visibility === 'team'
                                  ? t('native.sharing.noAddedAccess', 'No added access')
                                  : t('native.sharing.removeAccess', 'Remove access'),
                            },
                          ]}
                        />
                      </View>
                    ))
                )}
                {!readOnly && teammates.length > 0 ? (
                  <Select
                    title={t('native.sharing.addTeammate', 'Add a teammate')}
                    placeholder={t('native.sharing.addTeammate', 'Add a teammate')}
                    disabled={busy}
                    onValueChange={(id) => onGrant(id, 'view')}
                    options={teammates
                      .filter((person) => !(person.id in grants))
                      .map((person) => ({ value: person.id, label: person.name }))}
                  />
                ) : null}
              </View>
              {visibility === 'team' ? (
                <Text style={styles.helper}>
                  {t(
                    'native.sharing.teamNote',
                    'Removing added access does not remove Team view access. Choose Private to limit viewing to named people.',
                  )}
                </Text>
              ) : null}
              <Text style={styles.helper}>
                {readOnly
                  ? t('native.sharing.ownerOnly', 'Only the session owner can change sharing.')
                  : t('native.sharing.applyOnSave', 'Changes apply when you save. There are no public links.')}
              </Text>
              {error ? (
                <Text style={styles.error} accessibilityRole="alert">
                  {error}
                </Text>
              ) : null}
            </>
          )}
          {onRetry ? (
            <Button variant="ghost" onPress={onRetry}>
              {t('native.common.tryAgain', 'Try again')}
            </Button>
          ) : null}
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}

const styles = StyleSheet.create((theme) => ({
  body: { gap: theme.spacing(2), paddingBottom: theme.spacing(12) },
  group: { gap: theme.spacing(1) },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: theme.spacing(3),
    minHeight: 44,
  },
  person: { flex: 1, minWidth: 0, gap: theme.spacing(1) },
  heading: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  name: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.base, color: theme.colors.hi },
  helper: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeightRelaxed.sm,
    color: theme.colors.dim,
  },
  error: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeightRelaxed.sm,
    color: theme.colors.red,
  },
}));
