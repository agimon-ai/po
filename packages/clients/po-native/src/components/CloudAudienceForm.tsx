import { t } from '@agimon-ai/po-core/native';
import { Button, fontOf, SheetBody, SheetTitle } from '@agimon-ai/po-native-components';
import type { CloudSessionPreview } from '@agimon-ai/po-web-dashboard/core';
import { useEffect, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { NewSessionSheetProps } from './SessionSheets';

export function CloudAudienceForm({
  cloud,
  create,
}: {
  cloud: NonNullable<NewSessionSheetProps['cloud']>;
  create: (preview: CloudSessionPreview) => Promise<string | undefined>;
}) {
  const [choice, choose] = useState<string | null>();
  const [revision, reload] = useState(0);
  const [preview, setPreview] = useState<CloudSessionPreview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [shifted, setShifted] = useState(false);
  // The sheet is keyed by account and workspace. Parent renders recreate the context callbacks.
  const [load] = useState(() => cloud.preview);
  useEffect(() => {
    let active = true;
    setPreview(undefined);
    setError(undefined);
    void load(choice).then(
      (value) => {
        if (active) setPreview(value);
      },
      () => {
        if (active) setError(t('native.cloud.previewFailed', 'Could not confirm the profile and audience.'));
      },
    );
    return () => {
      active = false;
    };
  }, [load, choice, revision]);
  const submit = async () => {
    if (!preview || busy || preview.choice !== choice) return;
    setBusy(true);
    const failure = await create(preview);
    if (failure === undefined) return;
    if (failure === 'cloud_preview_changed') {
      setPreview(undefined);
      setShifted(true);
    } else setError(failure);
    setBusy(false);
  };
  const profile = preview?.expectedProfile;
  const team = preview?.team
    ? t('native.cloud.memberCount', '{team} ({count} members)', {
        team: preview.team.name,
        count: preview.team.memberCount,
      })
    : cloud.team;
  const shared = t('native.cloud.shared', 'Shared with {team}', { team });
  const pinned = t('native.cloud.pinned', 'Shared with {team} · Version-pinned', { team });
  const personal = t('native.cloud.personal', 'Personal profile');
  const organization = t('native.cloud.organization', 'Organization profile');
  const resolved = profile
    ? (preview?.profiles.find((entry) => entry.name === (profile.scope === 'org' ? 'org:' : '') + profile.id)
        ?.displayName ?? profile.id) +
      (profile.scope === 'org' ? ' v' + profile.version + ' · ' + organization : ' · ' + personal)
    : t('native.cloud.none', 'No profile');
  const profiles = preview?.profiles ?? [];
  const choices = [
    ...profiles.map((entry) => {
      const org = entry.name.startsWith('org:');
      const multiple = profiles.some((other) => other.name !== entry.name && other.name.startsWith('org:') === org);
      return {
        value: entry.name,
        label: org ? organization : personal,
        detail:
          (choice === entry.name ? resolved + ' · ' : multiple ? entry.displayName + ' · ' : '') +
          (org ? pinned : t('native.cloud.live', 'Private to you · Fixed at creation, updates live')),
      };
    }),
    {
      value: null,
      label: t('native.cloud.explicit', 'No profile (explicit)'),
      detail: t('native.cloud.shared', 'Shared with {team}', { team: preview?.team?.name ?? cloud.team }),
    },
    {
      value: undefined,
      label: t('native.cloud.inherited', 'Workspace default (inherited)'),
      detail: choice === undefined ? resolved : '',
    },
  ];
  return (
    <>
      <View style={s.header}>
        <Text style={s.copy}>
          {t('native.cloud.mobile', '{team} · Mobile', { team: preview?.team?.name ?? cloud.team })}
        </Text>
        <SheetTitle style={s.heading}>{t('native.sessionSheets.newSession', 'New session')}</SheetTitle>
      </View>
      <SheetBody style={s.body}>
        {shifted ? (
          <>
            <Text style={[s.hint, s.warning]}>{t('native.cloud.shifted', 'Session not created')}</Text>
            <Text style={s.copy}>
              {t('native.cloud.reviewChanged', 'Review the updated profile and audience before creating.')}
            </Text>
            <Button
              variant="primary"
              size="card"
              onPress={() => {
                setShifted(false);
                reload((n) => n + 1);
              }}
            >
              {t('native.cloud.review', 'Review audience')}
            </Button>
          </>
        ) : preview && preview.choice === choice ? (
          <>
            <Text style={s.label}>{t('native.cloud.audience', 'Profile and audience')}</Text>
            {choices.map(({ label, detail, value }) => (
              <Pressable
                key={JSON.stringify([label, value])}
                accessibilityRole="radio"
                accessibilityState={{ checked: value === choice }}
                disabled={busy}
                onPress={() => choose(value)}
                style={s.row}
              >
                <View style={s.flex}>
                  <Text style={s.title}>{label}</Text>
                  {detail ? <Text style={s.copy}>{detail}</Text> : null}
                </View>
                <Text style={s.title}>{value === choice ? '✓' : '○'}</Text>
              </Pressable>
            ))}
            <Text style={[s.hint, s.active]}>
              {preview.expectedAudience === 'private'
                ? t('native.cloud.fixed', 'Private to you · Profile cannot be switched')
                : shared}
            </Text>
            {preview.expectedAudience === 'org' ? (
              <Text style={s.copy}>
                {t(
                  'native.cloud.history',
                  'New readers can see earlier assistant messages, People-only notes and attachments.',
                )}
              </Text>
            ) : null}
            <Button variant="primary" size="card" style={s.touch} loading={busy} onPress={() => void submit()}>
              {t('native.sessionSheets.createSession', 'Create session')}
            </Button>
          </>
        ) : error ? (
          <Button onPress={() => reload((n) => n + 1)}>{t('native.cloud.review', 'Review audience')}</Button>
        ) : (
          <Text style={s.copy}>{t('native.cloud.loadingAudience', 'Checking audience…')}</Text>
        )}
        {error ? (
          <Text accessibilityRole="alert" style={s.copy}>
            {error}
          </Text>
        ) : null}
      </SheetBody>
    </>
  );
}
const s = StyleSheet.create((theme) => {
  const copy = {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    lineHeight: theme.lineHeight.lg,
    color: theme.colors.text,
  };
  const title = { ...copy, fontWeight: theme.fontWeight.semibold };
  return {
    copy,
    title,
    header: { paddingHorizontal: 20 },
    heading: { ...title, fontSize: theme.fontSize['2xl'], lineHeight: theme.lineHeight['2xl'] },
    body: { gap: 14, paddingHorizontal: 20, paddingVertical: 20 },
    touch: { minHeight: 48 },
    flex: { flex: 1 },
    label: { ...title, fontSize: theme.fontSize.xl, lineHeight: theme.lineHeight.xl, marginTop: 6 },
    hint: { ...title, padding: 12, borderRadius: theme.borderRadius.lg },
    active: { backgroundColor: theme.colors['tint-green'] },
    warning: { backgroundColor: theme.colors['tint-yellow'] },
    row: {
      minHeight: 48,
      paddingVertical: 10,
      borderBottomWidth: 1,
      borderColor: theme.colors.border,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
    },
  };
});
