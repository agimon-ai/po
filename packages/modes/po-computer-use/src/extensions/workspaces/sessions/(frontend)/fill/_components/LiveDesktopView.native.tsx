import { Badge, Button, fontOf } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { actionLabel, actionTime, liveDesktopView, speeds } from '../../_lib/liveDesktopView';
import type { LiveDesktopProps } from '../../_lib/liveDesktopView';

export function LiveDesktopView(props: LiveDesktopProps) {
  const { session, panel, stopStatus, onStop, onSpeed, onResume, resumeFailed, speedFailed } = props;
  const { name, title, paused, recording, owner, remaining, status, showResume, showSpeed, latest, history } =
    liveDesktopView(props);
  const speed = session.state.live?.cursorSpeed;
  const stopped = stopStatus === 'stopped';
  const warning = stopStatus === 'warning';
  const pending = stopStatus === 'pending';
  return (
    <View style={s.stack}>
      <View style={s.row}>
        <Text style={s.title}>
          {name}
          {title && ': ' + title}
        </Text>
        {!stopped && session.state.live && <Badge tone="neutral">{recording ? 'Recording' : 'Ephemeral'}</Badge>}
      </View>
      <Text accessibilityLiveRegion="polite" style={warning ? s.error : s.text}>
        {stopped
          ? 'Stopped · Control ended'
          : warning
            ? props.stopFailed
              ? 'Stop could not be sent. Control may still be active.'
              : 'Stop not confirmed after 10 seconds. Control may still be active.'
            : pending
              ? 'Stopping…'
              : session.state.phase === 'paused_takeover'
                ? owner
                  ? 'Paused · You took over'
                  : 'Paused · Owner took over'
                : (status === 'Po has control' ? 'In control' : status) + remaining}
      </Text>
      {!stopped && (
        <>
          {panel &&
            history.map((action) => (
              <Text key={action.timestamp} style={s.detail}>
                {actionTime(action.timestamp, true)} · {actionLabel(action)}
                {action.outcome === 'uncertain' ? ' · Outcome uncertain' : ''}
              </Text>
            ))}
          {latest && (
            <Text style={s.detail}>
              {panel ? actionTime(latest.timestamp, true) + '  ·  ' : ''}
              {actionLabel(latest)}
              {latest.outcome === 'uncertain' ? ' · Outcome uncertain' : ''}
            </Text>
          )}
          {resumeFailed && <Text style={s.error}>Resume was not confirmed.</Text>}
          {panel && speedFailed && <Text style={s.error}>Speed change was not confirmed.</Text>}
          {paused && (
            <Text style={s.text}>Only the Mac owner can resume control. Voice commands cannot resume it.</Text>
          )}
          <View style={s.row}>
            {showResume && (
              <Button variant="outline" onPress={onResume}>
                Resume Control
              </Button>
            )}
            <Button variant="danger" disabled={pending} onPress={onStop}>
              {warning ? 'Retry Stop' : 'Stop'}
            </Button>
          </View>
          {panel && showSpeed && (
            <>
              <Text style={s.text}>Cursor speed</Text>
              <View style={s.row}>
                {speeds.map((label) => (
                  <Button
                    key={label}
                    disabled={props.canSetSpeed === false}
                    variant={speed === label ? 'primary' : 'outline'}
                    onPress={() => onSpeed(label)}
                  >
                    {label[0].toUpperCase() + label.slice(1)}
                  </Button>
                ))}
              </View>
            </>
          )}
        </>
      )}
    </View>
  );
}
const s = StyleSheet.create((theme: PoNativeTheme) => {
  const body = { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.sm, color: theme.colors.text };
  return {
    stack: { gap: theme.spacing(3) },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      flexWrap: 'wrap',
      gap: theme.spacing(2),
      justifyContent: 'space-between',
    },
    title: { ...body, color: theme.colors.hi, fontWeight: theme.fontWeight.semibold },
    text: body,
    detail: { ...body, color: theme.colors.dim },
    error: { ...body, color: theme.colors.red },
  };
});
