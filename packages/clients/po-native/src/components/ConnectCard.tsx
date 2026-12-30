import { t } from '@agimon-ai/po-core/native';
import { AlertIcon, Button, fontOf, Input, Label, Panel, Spinner } from '@agimon-ai/po-native-components';
import { useSurfaceActivity } from '@agimon-ai/po-native-components/surfaceActivity';
import { PAIRING_REQUEST_TTL_MS } from '@agimon-ai/po-remote/remoteContract';
import { CameraView } from 'expo-camera';
import { useEffect, useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { useQrScanner } from '../hooks/useQrScanner';

export interface ConnectCardProps {
  /** Receives the scanned or pasted pairing URL. The URL fragment is secret and is never logged. */
  onPair: (url: string) => void;
  /** A claim is waiting for approval on the computer. */
  busy?: boolean;
  progress?: {
    phase: import('../services/pairing').PairingPhase;
    code?: string;
    startedAt?: number;
    fontScale?: number;
  };
  error?: string;
  /** The error is a relay link: offer Po Cloud sign-in as the fix, in rose rather than red. */
  errorNeedsCloud?: boolean;
  /** Opens Po Cloud sign-in, the path for a computer that is reached through the relay. */
  onUseCloud?: () => void;
  /** Stops waiting for approval. */
  onCancel?: () => void;
  /** Stories turn the camera off so renders stay deterministic. */
  cameraEnabled?: boolean;
  cameraBlocked?: boolean;
  /** Stories pin the wait clock so the countdown renders the same every time. */
  now?: () => number;
  /** Stories place the wait part way through, on the `now` clock. */
  waitStartedAt?: number;
}

const MINUTE_MS = 60_000;
/** The scheme and host of a pairing link; the secret lives in the fragment, so this part is safe to show. */
const LINK_HOST = /^https:\/\/([^/?#\s]+)/i;
const COUNTDOWN_TICK_MS = 5_000;

/** The approval wait in plain words: the computer drops the request after PAIRING_REQUEST_TTL_MS. */
export function approvalTimeLeft(remainingMs: number): string {
  if (remainingMs <= 0) return t('native.connect.expired', 'Request expired. Scan again.');
  if (remainingMs < MINUTE_MS) return t('native.connect.underMinute', 'Less than a minute left');
  return t('native.connect.minutesLeft', 'About {minutes} min left to approve', {
    minutes: Math.ceil(remainingMs / MINUTE_MS),
  });
}

function useApprovalTimeLeft(busy: boolean, now: () => number, waitStartedAt?: number): number {
  const surfaceActive = useSurfaceActivity();
  const [startedAt, setStartedAt] = useState<number>();
  const [current, setCurrent] = useState(now);
  useEffect(() => {
    if (!busy) return setStartedAt(undefined);
    setStartedAt(now());
  }, [busy, now]);
  useEffect(() => {
    if (!busy || !surfaceActive) return;
    setCurrent(now());
    const timer = setInterval(() => setCurrent(now()), COUNTDOWN_TICK_MS);
    return () => clearInterval(timer);
  }, [busy, now, surfaceActive]);
  return PAIRING_REQUEST_TTL_MS - (current - (waitStartedAt ?? startedAt ?? current));
}

const CORNERS = ['tl', 'tr', 'bl', 'br'] as const;

/** Home's connect card: scan the code shown on the computer, or paste its link. */
export function ConnectCard({
  onPair,
  busy = false,
  progress,
  error,
  errorNeedsCloud = false,
  onUseCloud,
  onCancel,
  cameraEnabled = true,
  cameraBlocked = false,
  now = Date.now,
  waitStartedAt,
}: ConnectCardProps) {
  const phase = progress?.phase ?? 'waiting';
  const waiting = phase === 'waiting' || phase === 'connectivity_uncertain';

  const [pasted, setPasted] = useState('');

  const pastedHost = LINK_HOST.exec(pasted.trim())?.[1];
  const { permission, denied, scanning, foreground, locked, submit, scan, setRescan, openSettings } = useQrScanner(
    cameraEnabled,
    busy,
    onPair,
    () => setPasted(''),
  );

  const remainingMs = useApprovalTimeLeft(busy && waiting && foreground, now, progress?.startedAt ?? waitStartedAt);
  if (busy) {
    const expired = waiting && remainingMs <= 0;
    const scale = progress?.fontScale ?? 1;
    return (
      <Panel style={styles.card}>
        {!expired ? <Spinner size="large" color="green" /> : null}
        <Text accessibilityLiveRegion="polite" style={styles.title(scale)}>
          {phase === 'claiming'
            ? t('native.connect.claiming', 'Requesting approval')
            : phase === 'finishing'
              ? t('native.connect.finishing', 'Finishing pairing')
              : phase === 'connectivity_uncertain'
                ? t('native.connect.checking', 'Checking approval after a connection drop')
                : t('native.connect.approveTitle', 'Approve this phone on your computer')}
        </Text>
        {waiting ? (
          <Text style={styles.body(scale)}>
            {progress?.code && !expired
              ? t('native.connect.compare', 'Match code {code} on your computer. {time}.', {
                  code: progress.code,
                  time: approvalTimeLeft(remainingMs),
                })
              : approvalTimeLeft(remainingMs)}
          </Text>
        ) : null}
        {phase !== 'finishing' && onCancel ? (
          <Button
            variant="ghost"
            onPress={() => {
              if (expired) setRescan(true);
              onCancel();
            }}
          >
            {expired ? t('native.connect.scanAgain', 'Scan again') : t('native.common.cancel', 'Cancel')}
          </Button>
        ) : null}
      </Panel>
    );
  }

  return (
    <Panel style={styles.card}>
      <View style={styles.viewfinder}>
        {cameraEnabled && foreground && scanning && permission?.granted === true ? (
          <CameraView
            style={StyleSheet.absoluteFill}
            facing="back"
            barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
            onBarcodeScanned={(result) => submit(result.data)}
            accessibilityLabel={t('native.connect.scanner', 'Pairing code scanner')}
          />
        ) : (
          <Text style={styles.meta}>{t('native.connect.pointCamera', 'Point the camera at the code')}</Text>
        )}
        {CORNERS.map((corner) => (
          <View key={corner} style={styles.corner(corner)} pointerEvents="none" />
        ))}
      </View>
      {scanning ? null : cameraBlocked || (permission?.granted === false && !permission.canAskAgain) ? (
        <Button variant="outline" size="lg" onPress={() => void openSettings()}>
          {t('native.connect.openSettings', 'Open Settings')}
        </Button>
      ) : (
        <Button
          variant={error && errorNeedsCloud ? 'outline' : 'primary'}
          size="lg"
          disabled={!cameraEnabled || locked}
          onPress={() => void scan()}
        >
          {t('native.connect.scan', 'Scan the code')}
        </Button>
      )}
      {cameraBlocked || (permission?.granted === false && !permission.canAskAgain) ? (
        <Text style={styles.meta}>
          {t(
            'native.connect.cameraOff',
            'Camera access is off for Po. Turn it on in your phone’s settings, or paste the link.',
          )}
        </Text>
      ) : denied && permission?.granted !== true ? (
        <Text style={styles.meta}>
          {t('native.connect.cameraNeeded', 'Camera access is needed to scan. Try again, or paste the link.')}
        </Text>
      ) : null}
      <View style={styles.or}>
        <View style={styles.rule} />
        <Text style={styles.meta}>{t('native.connect.orPaste', 'or paste the link')}</Text>
        <View style={styles.rule} />
      </View>
      <View style={styles.field}>
        <Label>{t('native.connect.link', 'Pairing link')}</Label>
        <View style={styles.inputRow}>
          <Input
            style={styles.input}
            invalid={Boolean(error)}
            value={pasted}
            onChangeText={setPasted}
            // no-untranslated-jsx: ignore - URL syntax example, not translated prose
            placeholder="https://..."
            autoCapitalize="none"
            autoCorrect={false}
            secureTextEntry
            autoComplete="off"
            spellCheck={false}
            accessibilityLabel={t('native.connect.link', 'Pairing link')}
          />
          <Button
            variant="outline"
            size="md"
            onPress={() => submit(pasted)}
            accessibilityLabel={t('native.connect.withLink', 'Connect with link')}
          >
            {t('native.connect.connect', 'Connect')}
          </Button>
        </View>
        {pasted ? (
          <View style={styles.inputRow}>
            <Text style={[styles.meta, styles.input]} numberOfLines={1}>
              {pastedHost
                ? t('native.connect.linkHost', 'Connects to {host}', { host: pastedHost })
                : t('native.connect.linkUnknown', 'This does not look like a pairing link.')}
            </Text>
          </View>
        ) : null}
        {error ? (
          <View style={styles.error} accessibilityRole="alert">
            <AlertIcon size={14} color={errorNeedsCloud ? 'magenta' : 'red'} />
            <Text style={errorNeedsCloud ? styles.askText : styles.errorText}>{error}</Text>
          </View>
        ) : null}
        {error && errorNeedsCloud && onUseCloud ? (
          <Button variant="primary" size="md" onPress={onUseCloud}>
            {t('native.connect.signInCloud', 'Sign in to Po Cloud')}
          </Button>
        ) : null}
      </View>
      {onUseCloud && !(error && errorNeedsCloud) ? (
        <Button variant="ghost" size="md" onPress={onUseCloud}>
          {t('native.connect.useCloud', 'Use my Po Cloud account')}
        </Button>
      ) : null}
    </Panel>
  );
}

const CORNER = 28;
const CORNER_INSET = { vertical: 24, horizontal: 88 } as const;

const styles = StyleSheet.create((theme) => {
  const sans = fontOf(theme.fontFamily.sans);
  const text = (size: 'sm' | 'base' | 'lg', color: string) => ({
    fontFamily: sans,
    fontSize: theme.fontSize[size],
    lineHeight: theme.lineHeight[size],
    color,
  });
  return {
    card: { gap: theme.spacing(4), padding: theme.spacing(4) },
    viewfinder: {
      height: 180,
      overflow: 'hidden',
      borderRadius: theme.borderRadius.lg,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: theme.colors.deep,
    },
    corner: (corner: (typeof CORNERS)[number]) => ({
      position: 'absolute',
      width: CORNER,
      height: CORNER,
      borderRadius: 4,
      borderColor: theme.colors.green,
      ...(corner[0] === 't'
        ? { top: CORNER_INSET.vertical, borderTopWidth: 3 }
        : { bottom: CORNER_INSET.vertical, borderBottomWidth: 3 }),
      ...(corner[1] === 'l'
        ? { left: CORNER_INSET.horizontal, borderLeftWidth: 3 }
        : { right: CORNER_INSET.horizontal, borderRightWidth: 3 }),
    }),
    meta: { ...text('sm', theme.colors.dim), lineHeight: theme.lineHeightRelaxed.sm },
    or: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(3) },
    rule: { flex: 1, height: StyleSheet.hairlineWidth, backgroundColor: theme.colors.border },
    field: { gap: theme.spacing(2) },
    inputRow: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
    input: { flex: 1 },
    error: { flexDirection: 'row', alignItems: 'flex-start', gap: theme.spacing(1.5) },
    errorText: { ...text('sm', theme.colors.red), flex: 1, lineHeight: theme.lineHeightRelaxed.sm },
    askText: { ...text('sm', theme.colors.magenta), flex: 1, lineHeight: theme.lineHeightRelaxed.sm },
    title: (scale: number) => ({ color: theme.colors.hi, fontSize: theme.fontSize.lg * scale }),
    body: (scale: number) => ({ color: theme.colors.hi, fontSize: theme.fontSize.base * scale }),
  };
});
