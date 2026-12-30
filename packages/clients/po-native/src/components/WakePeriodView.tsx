import { t } from '@agimon-ai/po-core/native';
import { Button, Input, Label, fontOf } from '@agimon-ai/po-native-components';
import { parseWakeMinutes } from '@agimon-ai/po-web-dashboard/core';
import { useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { SessionChoicesView, sessionChoicesStyles } from './SessionChoicesView';

export function WakePeriodView({
  summary,
  help,
  minutes,
  override,
  busy = false,
  error,
  save,
  onBack,
}: {
  summary: string;
  help: string;
  minutes: number;
  override: boolean;
  busy?: boolean;
  error?: string;
  save: (ms: number | null) => Promise<boolean>;
  onBack: () => void;
}) {
  const [draft, setDraft] = useState(String(minutes));
  const value = parseWakeMinutes(draft);
  const message = value === undefined ? t('native.wake.invalid', 'Enter a whole number from 15 to 10,080.') : error;
  const apply = async (ms: number | null) => {
    if (await save(ms)) onBack();
  };
  return (
    <SessionChoicesView
      title={t('native.sessionOptions.wake', 'Wake period')}
      onBack={busy ? undefined : onBack}
      header={
        <View style={styles.stack}>
          <Text style={sessionChoicesStyles.meta}>{summary}</Text>
          <Text style={sessionChoicesStyles.meta}>
            {t(
              'native.wake.explainer',
              'How long Po waits between check-ins and how far ahead it looks for scheduled work. Upcoming work can skip a check-in without changing when events run.',
            )}
          </Text>
          <Label>{t('native.wake.period', 'Period (minutes)')}</Label>
          <Input
            accessibilityLabel={t('native.wake.period', 'Period (minutes)')}
            keyboardType="number-pad"
            value={draft}
            onChangeText={setDraft}
            disabled={busy}
          />
          <Text style={sessionChoicesStyles.meta}>{help}</Text>
          {message ? (
            <Text style={styles.error} accessibilityRole="alert">
              {message}
            </Text>
          ) : null}
        </View>
      }
      footer={
        <View style={styles.stack}>
          <Button
            variant="primary"
            disabled={busy || value === undefined}
            onPress={() => {
              if (value !== undefined) void apply(value);
            }}
          >
            {t('native.wake.save', 'Save')}
          </Button>
          {override ? (
            <Button variant="ghost" disabled={busy} onPress={() => void apply(null)}>
              {t('native.wake.reset', 'Reset to profile')}
            </Button>
          ) : null}
        </View>
      }
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  stack: { gap: theme.spacing(3) },
  error: { color: theme.colors.red, fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.sm },
}));
