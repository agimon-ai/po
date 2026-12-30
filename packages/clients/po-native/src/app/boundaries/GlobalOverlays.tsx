import { t } from '@agimon-ai/po-core/native';
import { InfoStrip } from '@agimon-ai/po-native-components';
import { sessionsStore, qualifyHostId } from '@agimon-ai/po-web-dashboard/core';
import { useStore } from '@tanstack/react-store';
import { useCallback, useEffect } from 'react';
import { View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { hostDisplayName } from '../../services/deviceTrust';
import { isNativeTargetVisible } from '../../services/nativePush';
import { localeStore } from '../locale';
import { useIdentity } from './IdentityProvider';
import { useRuntime } from './RuntimeProvider';

/** The in-app notice, drawn over whichever screen is open. */
export function GlobalOverlays() {
  const { connection } = useIdentity();
  const { focusedSession, overlays, taps } = useRuntime();
  const hostStates = useStore(connection.store, (state) => state.states);
  // Labels read the language at render; a new pick redraws them.
  useStore(localeStore, (pick) => pick);
  // Opening the session a notice is about can make its subject visible, so focus re-checks the notice.
  useStore(focusedSession);
  const front = useStore(overlays.store, (state) => state.notices[0]);
  const source = front && hostStates.find(({ host }) => host.id === front.hostRef);
  const noticeSession = useStore(sessionsStore, (state) =>
    front ? state.byId[qualifyHostId(front.hostRef, front.sessionId)] : undefined,
  );
  const allowed =
    front &&
    source &&
    noticeSession &&
    noticeSession.canInteract !== false &&
    noticeSession.attach !== 'refused' &&
    !source.admissionLost &&
    source.status !== 'update_required' &&
    !isNativeTargetVisible(front);
  const dismissFront = useCallback(() => {
    if (front) overlays.dismiss(front);
  }, [front, overlays]);
  useEffect(() => {
    if (!front) return;
    if (!allowed) return dismissFront();
    const timer = setTimeout(dismissFront, 8000);
    return () => clearTimeout(timer);
  }, [front, allowed, dismissFront]);
  if (!front || !source || !allowed) return null;
  return (
    <View style={styles.foregroundNotice} accessibilityLiveRegion="polite">
      <InfoStrip
        message={[
          hostDisplayName(source.host),
          noticeSession?.summary.name,
          front.title,
          front.refKind === 'approval' ? undefined : front.body,
        ]
          .filter(Boolean)
          .join(' · ')}
        dismissLabel={t('native.common.dismiss', 'Dismiss')}
        onDismiss={dismissFront}
        actionLabel={
          front.refKind === 'question'
            ? t('native.notice.reviewQuestion', 'Review question')
            : t('native.notice.review', 'Review')
        }
        onAction={() => {
          dismissFront();
          taps.review(front);
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create((_theme, rt) => ({
  foregroundNotice: { position: 'absolute', top: rt.insets.top, left: 0, right: 0 },
}));
