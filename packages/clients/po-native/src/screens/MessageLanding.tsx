import { t } from '@agimon-ai/po-core/native';
import {
  Button,
  Sheet,
  SheetBody,
  SheetHeader,
  SheetContent,
  SheetTitle,
  Spinner,
  fontOf,
} from '@agimon-ai/po-native-components';
import { useStore } from '@tanstack/react-store';
import { useEffect, useState } from 'react';
import { Text } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { lookupTap, type Landing } from '../services/messageLanding';
import { collaborationClients } from '../services/sessionRuntime';

export function MessageLanding({
  sessionId,
  eventId,
  visible,
  onClose,
}: {
  sessionId: string;
  eventId: string;
  visible: { current: string | undefined };
  onClose: () => void;
}) {
  const source = useStore(collaborationClients, (state) => state[sessionId]);
  const [attempt, retry] = useState(0);
  const [result, setResult] = useState<{ source: typeof source; attempt: number; value: Landing }>();
  useEffect(() => {
    if (!source) return;
    let live = true;
    const active = () => live && collaborationClients.state[sessionId] === source;
    void lookupTap(source, eventId, active).then((value) => {
      if (active()) setResult({ source, attempt, value });
    });
    return () => {
      live = false;
    };
  }, [source, eventId, sessionId, attempt]);
  const value = !source ? 'retry' : result?.source === source && result.attempt === attempt ? result.value : undefined;
  useEffect(() => {
    if (value && typeof value === 'object') visible.current = eventId;
    return () => {
      visible.current = undefined;
    };
  }, [value, eventId, visible]);
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <SheetContent keep>
        <SheetHeader>
          <SheetTitle>
            {value && typeof value === 'object' && value.journal === 'people_only'
              ? t('native.home.attention.private', 'People-only message')
              : t('native.home.attention.original', 'Original message')}
          </SheetTitle>
        </SheetHeader>
        <SheetBody>
          {!value ? (
            <Spinner />
          ) : value === 'retry' ? (
            <>
              <Text style={styles.body}>
                {t('native.home.attention.retry', 'Reconnect to load the original message.')}
              </Text>
              <Button onPress={() => retry((n) => n + 1)}>{t('native.common.tryAgain', 'Try again')}</Button>
            </>
          ) : value === 'unavailable' ? (
            <Text style={styles.body}>
              {t('native.home.attention.unavailable', 'This message is no longer available.')}
            </Text>
          ) : (
            <Text style={styles.body}>{value.text}</Text>
          )}
          <Button variant="ghost" onPress={onClose}>
            {t('native.common.close', 'Close')}
          </Button>
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}
const styles = StyleSheet.create((theme) => ({
  body: {
    fontFamily: fontOf(theme.fontFamily.sans),
    color: theme.colors.text,
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeightRelaxed.base,
  },
}));
