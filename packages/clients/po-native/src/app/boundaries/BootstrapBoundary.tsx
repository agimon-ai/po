import { setUiTraceSink } from '@agimon-ai/po-web-dashboard/core';
import { useStore } from '@tanstack/react-store';
import { type ReactNode, useEffect } from 'react';
import { View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { recordNativeLog } from '../../services/logExport';
import { loadAppearance } from '../appearance';
import { loadAutoUpdates } from '../appUpdates';
import { loadBackdropChoice } from '../backdropChoice';
import { loadFirstHomeAt, loadFirstSessionWelcome, loadSentFromPhone } from '../firstSteps';
import { HostBackdrop, useBackdropFills } from '../HostBackdrop';
import { loadLocale } from '../locale';
import { useNativeTemplateHost } from '../nativeTemplate';
import { loadOtherWorkspacesOpen } from '../otherWorkspaces';
import { loadSessionView } from '../sessionView';
import { useIdentity } from './IdentityProvider';
import { useRuntime } from './RuntimeProvider';

// Store-update and render rollups ride the same OTLP queue as warnings and crashes.
setUiTraceSink((records) => {
  for (const record of records) recordNativeLog(record.level, record.event, undefined, record.attributes);
});

/** Reads this phone's saved preferences and holds the first screen until the last templates are back from disk. */
export function BootstrapBoundary({ children }: { children: ReactNode }) {
  const { connection } = useIdentity();
  const { boot } = useRuntime();
  const { states: hostStates, phase } = useStore(connection.store);
  const booted = useStore(boot.store, (state) => state.booted);
  useEffect(loadSentFromPhone, []);
  useEffect(loadFirstHomeAt, []);
  useEffect(loadFirstSessionWelcome, []);
  useEffect(loadAppearance, []);
  useEffect(loadLocale, []);
  useEffect(loadOtherWorkspacesOpen, []);
  useEffect(() => void loadAutoUpdates(), []);
  useEffect(loadSessionView, []);
  const backdropHost = useNativeTemplateHost();
  // The chosen background lives in that computer's config, so it is read once the computer answers.
  useEffect(() => {
    if (phase === 'ready') void loadBackdropChoice(backdropHost);
  }, [phase, backdropHost]);
  const backdropFills = useBackdropFills(hostStates);
  return (
    <>
      <HostBackdrop fills={backdropFills} />
      {booted ? children : <View style={styles.boot} />}
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  boot: { flex: 1, backgroundColor: theme.colors.bg },
}));
