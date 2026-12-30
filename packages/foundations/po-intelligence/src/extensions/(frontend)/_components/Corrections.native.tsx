import { useLocale, useT } from '@agimon-ai/po-core/native';
import {
  Button,
  fontOf,
  Sheet,
  SheetBody,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
  Textarea,
} from '@agimon-ai/po-native-components';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { PageDocument } from '../../../types/objectivesPage';
import type {} from '../../../types/unistyles.native';
import { correctionNote, correctionStatus, type ObjectivesClient, shownTime } from '../_lib/objectivesModel';
import { MAX_CORRECTION, useCorrections } from '../_lib/useObjectives';

/** Tells the assistant what is wrong with its page. It changes no number: the assistant answers and fixes the page. */
export function Corrections({
  client,
  page,
  refresh,
  defaultOpen,
}: {
  client: ObjectivesClient | undefined;
  page: PageDocument;
  refresh?: (signal: AbortSignal) => Promise<void>;
  defaultOpen?: boolean;
}) {
  const t = useT();
  const locale = useLocale();
  const { corrections, text, state, write, send } = useCorrections(client, page, refresh);
  const label = t('intelligence.objectives.correction.label', 'What is wrong?');
  const note = correctionNote(t, state);
  return (
    <Sheet {...(defaultOpen ? { defaultOpen } : {})}>
      <SheetTrigger variant="outline">{t('intelligence.objectives.correction.open', 'Correct')}</SheetTrigger>
      <SheetContent keep={text.trim() !== ''}>
        <SheetHeader>
          <SheetTitle>{t('intelligence.objectives.correction.title', 'Correct this page')}</SheetTitle>
        </SheetHeader>
        <SheetBody>
          <Textarea
            accessibilityLabel={label}
            placeholder={label}
            rows={4}
            autoCorrect
            maxLength={MAX_CORRECTION}
            value={text}
            disabled={state === 'sending'}
            onChangeText={write}
          />
          <Button
            variant="primary"
            style={styles.send}
            loading={state === 'sending'}
            disabled={!text.trim() || state === 'sending' || state === 'changed'}
            onPress={() => void send()}
          >
            {state === 'not-sent' || state === 'not-verified'
              ? t('intelligence.objectives.retry', 'Try again')
              : t('intelligence.objectives.correction.send', 'Send')}
          </Button>
          {note === undefined ? null : (
            <Text accessibilityLiveRegion="polite" style={styles.detail}>
              {note}
            </Text>
          )}
          {corrections.map((correction) => (
            <View key={correction.correctionId} style={styles.correction}>
              <Text style={styles.value}>{correction.text}</Text>
              <Text style={styles.detail}>
                {correctionStatus(t, page.positions, page.positionId, correction) +
                  ' · ' +
                  shownTime(t, correction.answer?.at ?? correction.writtenAt, locale)}
              </Text>
              {correction.answer ? <Text style={[styles.value, styles.answer]}>{correction.answer.text}</Text> : null}
            </View>
          ))}
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}

const styles = StyleSheet.create((theme) => ({
  send: { alignSelf: 'flex-start' },
  correction: {
    gap: theme.spacing(1),
    paddingTop: theme.spacing(3),
    borderTopWidth: 1,
    borderTopColor: theme.colors['border-soft'],
  },
  answer: { paddingLeft: theme.spacing(3), borderLeftWidth: 1, borderLeftColor: theme.colors.border },
  detail: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  value: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    color: theme.colors.text,
  },
}));
