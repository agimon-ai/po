import { useT } from '@agimon-ai/po-core/native';
import { Button, CopyButton, fontOf } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useEffect, useRef, useState } from 'react';
import { Share, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { ArtifactActions, ArtifactShareResult } from '../../../../../types/artifacts';
import { formatShareExpiry, shareFailureCopy } from '../_lib/artifactPreviewState';
import { fetchArtifactActions, shareArtifact } from '../_lib/artifactsApi.native';

const DEFAULT_ACTIONS: ArtifactActions = { reveal: false, share: false };
const TOUCH_TARGET_MIN = 44;

/** Fetches per-surface action availability once per mounted native panel and discards stale responses. */
export function useNativeArtifactActions(sessionId: string | null): ArtifactActions {
  const [state, setState] = useState<{ sessionId: string | null; actions: ArtifactActions }>({
    sessionId: null,
    actions: DEFAULT_ACTIONS,
  });
  useEffect(() => {
    if (sessionId === null) return;
    const controller = new AbortController();
    void fetchArtifactActions(sessionId, controller.signal).then((actions) => {
      if (!controller.signal.aborted) setState({ sessionId, actions });
    });
    return () => controller.abort();
  }, [sessionId]);
  return state.sessionId === sessionId ? state.actions : DEFAULT_ACTIONS;
}

/** Confirmation, copy, and built-in native Share sheet flow for one temporary download link. */
export function ArtifactShareAction({ sessionId, path, label }: { sessionId: string; path: string; label?: string }) {
  const t = useT();
  const targetKey = `${sessionId}:${path}`;
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [shared, setShared] = useState<{ key: string; result: ArtifactShareResult }>();
  const [error, setError] = useState<{ key: string; text: string }>();
  const controllerRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      controllerRef.current?.abort();
      controllerRef.current = null;
    };
  }, [targetKey]);

  const expanded = expandedKey === targetKey;
  const pending = pendingKey === targetKey;
  const currentShared = shared?.key === targetKey ? shared.result : undefined;
  const currentError = error?.key === targetKey ? error.text : undefined;

  useEffect(() => {
    if (!currentShared) return;
    const remaining = Math.max(0, currentShared.expiresAt - Date.now());
    const timer = setTimeout(() => setShared(undefined), remaining);
    return () => clearTimeout(timer);
  }, [currentShared]);

  const close = () => {
    controllerRef.current?.abort();
    controllerRef.current = null;
    setExpandedKey(null);
    setPendingKey(null);
    setShared(undefined);
    setError(undefined);
  };

  const create = async () => {
    if (pending) return;
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    setPendingKey(targetKey);
    setError(undefined);
    try {
      const result = await shareArtifact(sessionId, path, controller.signal);
      if (!controller.signal.aborted) setShared({ key: targetKey, result });
    } catch (err) {
      if (!controller.signal.aborted) setError({ key: targetKey, text: shareFailureCopy(err, t) });
    } finally {
      if (controllerRef.current === controller) {
        controllerRef.current = null;
        setPendingKey(null);
      }
    }
  };

  const name = label ?? path.split('/').at(-1) ?? t('artifact.ui.file', 'file');

  if (!expanded) {
    return (
      <Button variant="outline" style={styles.minTouch} onPress={() => setExpandedKey(targetKey)}>
        {t('artifact.ui.share', 'Share temporary link')}
      </Button>
    );
  }

  return (
    <View style={styles.card}>
      {currentShared ? (
        <>
          <Text style={styles.note}>
            {t(
              'artifact.ui.shareCreated',
              'Anyone with this link can download {name}. Expires at {time} (up to {max} download attempts).',
              {
                name,
                time: formatShareExpiry(currentShared.expiresAt),
                max: String(currentShared.maxDownloads),
              },
            )}
          </Text>
          <View style={styles.urlRow}>
            <Text numberOfLines={2} selectable style={styles.url}>
              {currentShared.url}
            </Text>
            <CopyButton text={currentShared.url} label={t('artifact.ui.shareLink', 'temporary link')} />
          </View>
          <View style={styles.row}>
            <Button
              variant="outline"
              style={styles.minTouch}
              onPress={() => {
                void Share.share({ url: currentShared.url, message: currentShared.url });
              }}
            >
              {t('artifact.ui.shareSheet', 'Share')}
            </Button>
            <Button variant="primary" style={styles.minTouch} onPress={close}>
              {t('artifact.ui.done', 'Done')}
            </Button>
          </View>
        </>
      ) : (
        <>
          <Text style={styles.note}>
            {t(
              'artifact.ui.shareWarning',
              'Anyone with the link can download this file. The link expires after 10 minutes or 3 download attempts.',
            )}
          </Text>
          {currentError ? <Text style={styles.error}>{currentError}</Text> : null}
          <View style={styles.row}>
            <Button variant="ghost" style={styles.minTouch} disabled={pending} onPress={close}>
              {t('artifact.ui.cancel', 'Cancel')}
            </Button>
            <Button variant="primary" style={styles.minTouch} disabled={pending} onPress={() => void create()}>
              {pending
                ? t('artifact.ui.shareCreating', 'Creating link...')
                : t('artifact.ui.shareCreate', 'Create temporary link')}
            </Button>
          </View>
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  card: {
    gap: theme.spacing(2),
    padding: theme.spacing(3),
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.panel,
  },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing(2), justifyContent: 'flex-end' },
  urlRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
    paddingHorizontal: theme.spacing(2),
    paddingVertical: theme.spacing(1.5),
    borderRadius: theme.borderRadius.sm,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.deep,
  },
  url: {
    flex: 1,
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.xs,
    color: theme.colors.text,
  },
  note: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    color: theme.colors.dim,
  },
  error: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    color: theme.colors.red,
  },
  minTouch: { minHeight: TOUCH_TARGET_MIN, minWidth: TOUCH_TARGET_MIN },
}));
