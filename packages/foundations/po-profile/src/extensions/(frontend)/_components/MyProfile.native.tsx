import { useT } from '@agimon-ai/po-core/native';
import {
  AgentAvatar,
  Button,
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  KebabIcon,
  fontOf,
  Input,
  Label,
  Textarea,
} from '@agimon-ai/po-native-components';
import { Image, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type {} from '../../../types/unistyles.native';
import { myProfileCopy, type MyProfileProps } from './myProfileTypes';

export function MyProfile({
  draft,
  status,
  picking,
  invalid,
  prefilled,
  synced,
  avatar,
  avatarUnavailable,
  message: customMessage,
  notice,
  latest,
  canKeepDraft,
  onChange,
  onSave,
  onRetry,
  onReviewLatest,
  onKeepDraft,
  onUseLatest,
  onChooseImage,
  onRemoveImage,
}: MyProfileProps) {
  const t = useT();
  const {
    myProfileFields,
    profileDisclosure,
    globalProfileDisclosure,
    globalFieldsNote,
    memoryDisclosure,
    profileStateCopy,
  } = myProfileCopy(t);
  const blocked = ['saving', 'conflict', 'unavailable', 'loading'].includes(status) || picking === true;
  const message =
    customMessage ?? (status in profileStateCopy ? profileStateCopy[status as keyof typeof profileStateCopy] : '');
  return (
    <View style={styles.screen}>
      <View style={styles.header}>
        <Text accessibilityRole="header" style={styles.title}>
          {t('profile.ui.myProfile', 'My profile')}
        </Text>
        <Text style={styles.dim}>{t('profile.ui.helpPoWorkWithYouYourWay', 'Help Po work with you, your way.')}</Text>
        <Text style={styles.dim}>{synced ? globalProfileDisclosure : profileDisclosure}</Text>
      </View>
      {status === 'loading' || status === 'unavailable' ? (
        <View style={styles.section} accessibilityLiveRegion="polite">
          <Text style={styles.dim}>{message}</Text>
          {status === 'unavailable' ? (
            <Button variant="outline" size="card" onPress={() => onRetry()}>
              {t('profile.ui.tryAgain', 'Try again')}
            </Button>
          ) : null}
        </View>
      ) : (
        <>
          <View style={styles.field}>
            <Label>{t('profile.ui.avatar', 'Avatar')}</Label>
            <View style={styles.avatarRow}>
              {avatar ? (
                <Image
                  source={{ uri: avatar }}
                  accessibilityLabel={t('profile.ui.yourAvatar', 'Your avatar')}
                  style={styles.avatar}
                />
              ) : (
                <AgentAvatar name={draft.name.trim() || '?'} />
              )}
              {avatar ? (
                <DropdownMenu>
                  <DropdownMenuTrigger
                    variant="outline"
                    size="card"
                    accessibilityLabel={t('profile.ui.avatarActions', 'Avatar actions')}
                    disabled={blocked}
                  >
                    <KebabIcon size={16} />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent>
                    <DropdownMenuItem disabled={!onChooseImage} onSelect={onChooseImage}>
                      {t('profile.ui.changeImage', 'Change image')}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={onRemoveImage}>
                      {t('profile.ui.removeImage', 'Remove image')}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : (
                <Button variant="outline" size="card" disabled={blocked || !onChooseImage} onPress={onChooseImage}>
                  {t('profile.ui.chooseImage', 'Choose image')}
                </Button>
              )}
            </View>
            <Text style={styles.dim}>
              {avatarUnavailable
                ? t(
                    'profile.ui.imageSelectionIsNotAvailableInThisClientYou',
                    'Image selection is not available in this client. You can still edit your profile.',
                  )
                : t(
                    'profile.ui.optionalUploadAnImageFromYourDeviceNotA',
                    'Optional. Upload an image from your device, not a URL.',
                  )}
            </Text>
          </View>
          {synced ? <Text style={styles.dim}>{globalFieldsNote}</Text> : null}
          {myProfileFields.map((field) => {
            const error = field.key === 'name' && invalid;
            const shared = {
              value: draft[field.key],
              placeholder: field.placeholder,
              disabled: blocked,
              readOnly: synced,
              maxLength: field.limit,
              invalid: error,
              accessibilityLabel:
                field.key === 'name' && !synced
                  ? t('profile.person.requiredLabel', '{label}, required', { label: field.label })
                  : field.label,
              accessibilityHint: synced
                ? globalFieldsNote
                : error
                  ? profileStateCopy.validation
                  : 'help' in field
                    ? field.help
                    : t('profile.person.maxCharacters', 'Up to {limit} characters.', { limit: field.limit }),
              onChangeText: (value: string) => {
                onChange(field.key, value);
              },
            };
            return (
              <View key={field.key} style={styles.field}>
                <Label>
                  {field.label}
                  {field.key === 'name' && !synced ? t('profile.person.required', ' (required)') : ''}
                </Label>
                {'rows' in field ? (
                  <Textarea {...shared} rows={field.rows} />
                ) : (
                  <Input {...shared} autoCapitalize={field.key === 'name' ? 'words' : 'sentences'} />
                )}
                {synced ? null : <Text style={error ? styles.error : styles.dim}>{shared.accessibilityHint}</Text>}
                {field.key === 'name' && prefilled ? (
                  <Text style={styles.dim}>
                    {t(
                      'profile.ui.suggestedFromYourSignedInAccountYouCanChange',
                      'Suggested from your signed-in account. You can change it.',
                    )}
                  </Text>
                ) : null}
              </View>
            );
          })}
          <View style={styles.section}>
            <Text accessibilityRole="header" style={styles.preference}>
              {t('profile.ui.sharedConversationSharedMemory', 'Shared conversation, shared memory')}
            </Text>
            <Text style={styles.dim}>{memoryDisclosure}</Text>
          </View>
          {status === 'conflict' ? (
            <View style={styles.conflict} accessibilityLiveRegion="polite">
              <Text style={styles.body}>{message}</Text>
              {latest ? (
                <View style={styles.field}>
                  <Text style={styles.body}>{t('profile.ui.latestOnThisHost', 'Latest on this host')}</Text>
                  {myProfileFields.map((field) => (
                    <Text key={field.key} style={styles.dim}>
                      {field.label}:{' '}
                      {field.key === 'occupation'
                        ? latest.role
                        : latest[field.key] || t('profile.person.empty', '(empty)')}
                    </Text>
                  ))}
                  <Text style={styles.dim}>
                    {t('profile.ui.avatarCopy', 'Avatar:')}
                    {latest.avatar ? t('profile.ui.imageSet', 'Image set') : t('profile.ui.noImage', 'No image')}
                  </Text>
                  {latest.avatar ? (
                    <Image
                      source={{ uri: latest.avatar }}
                      accessibilityLabel={t('profile.ui.latestAvatar', 'Latest avatar')}
                      style={styles.avatar}
                    />
                  ) : null}
                  <Button variant="outline" size="card" disabled={canKeepDraft === false} onPress={onKeepDraft}>
                    {t('profile.ui.keepMyDraft', 'Keep my draft')}
                  </Button>
                  <Button variant="outline" size="card" onPress={onUseLatest}>
                    {t('profile.ui.useLatestInstead', 'Use latest instead')}
                  </Button>
                </View>
              ) : (
                <Button variant="outline" size="card" onPress={onReviewLatest}>
                  {t('profile.ui.reviewLatest', 'Review latest')}
                </Button>
              )}
            </View>
          ) : null}
          {status === 'failed' ? (
            <View style={styles.field}>
              <Text accessibilityRole="alert" style={styles.error}>
                {message}
              </Text>
              <Button variant="outline" size="card" onPress={onReviewLatest}>
                {t('profile.ui.reviewLatest', 'Review latest')}
              </Button>
            </View>
          ) : null}
          <View style={styles.section}>
            <Button variant="primary" size="card" disabled={blocked} onPress={onSave}>
              {status === 'saving'
                ? t('profile.ui.savingCopy', 'Saving…')
                : t('profile.ui.saveProfile', 'Save profile')}
            </Button>
            <Text style={styles.dim} accessibilityLiveRegion="polite">
              {status === 'saving'
                ? message
                : t('profile.ui.onlyYouCanEditYourProfile', 'Only you can edit your profile.')}
            </Text>
          </View>
        </>
      )}
      {notice ? (
        <Text style={styles.dim} accessibilityLiveRegion="polite">
          {notice}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  screen: {
    flexGrow: 1,
    backgroundColor: theme.colors.bg,
    padding: theme.spacing(4),
    paddingBottom: theme.spacing(8),
    gap: theme.spacing(5),
  },
  header: { gap: theme.spacing(2) },
  field: { gap: theme.spacing(2) },
  avatar: { width: theme.spacing(8), height: theme.spacing(8), borderRadius: theme.borderRadius.full },
  avatarRow: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(3) },
  section: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: theme.colors['border-soft'],
    paddingTop: theme.spacing(4),
    gap: theme.spacing(3),
  },
  title: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    lineHeight: theme.lineHeight.lg,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  preference: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.magenta,
  },
  body: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeightRelaxed.base,
    color: theme.colors.hi,
  },
  dim: {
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
  conflict: {
    gap: theme.spacing(3),
    padding: theme.spacing(3),
    borderWidth: 1,
    borderRadius: theme.borderRadius.md,
    borderColor: theme.colors['edge-yellow'],
    backgroundColor: theme.colors['tint-yellow'],
  },
}));
