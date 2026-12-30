import { Button, Panel, PoNativeProvider } from '@agimon-ai/po-native-components';
import { NATIVE_THEMES } from '@agimon-ai/po-theme';
import { useState } from 'react';
import { Text, View } from 'react-native';
import { ScopedTheme } from 'react-native-unistyles';

import type {} from '../../../../types/unistyles.native';
const meta = { title: 'Native/Home/Blockers', tags: ['style-system', 'mockup', 'native'] };
export default meta;
function Blockers({
  attention = false,
  conflict = false,
  late = false,
}: {
  attention?: boolean;
  conflict?: boolean;
  late?: boolean;
}) {
  const [details, setDetails] = useState(false);
  const [review, setReview] = useState(false);
  const [notice, setNotice] = useState('');
  const stale = conflict && !notice;
  const theme = NATIVE_THEMES.light;
  const body = { color: theme.colors.text, fontSize: theme.fontSize.base, lineHeight: theme.lineHeightRelaxed.base };
  const heading = { ...body, fontWeight: '600' as const };
  const muted = { ...body, color: theme.colors.dim };
  return (
    <ScopedTheme name="light">
      <PoNativeProvider>
        <View style={{ width: '100%', maxWidth: 350, backgroundColor: theme.colors.bg, padding: theme.spacing(4) }}>
          {attention ? (
            <Panel>
              <View style={{ gap: theme.spacing(2) }}>
                <Text accessibilityRole="header" style={heading}>
                  Needs you · Publish release notes?
                </Text>
                <Text style={body}>Review the public draft before Polo posts it.</Text>
                {review && <Text style={body}>“Version 2 adds offline reading.” · Public changelog</Text>}
                {stale ? (
                  <>
                    <Text style={body}>This decision changed. Nothing was sent.</Text>
                    <Button onPress={() => setNotice('Updated draft loaded. Review it again.')}>Refresh</Button>
                  </>
                ) : (
                  <Button onPress={() => setReview(!review)}>{review ? 'Hide draft' : 'Review draft'}</Button>
                )}
                {notice && <Text style={body}>{notice}</Text>}
              </View>
            </Panel>
          ) : (
            <Panel>
              <View style={{ gap: theme.spacing(2) }}>
                <Text accessibilityRole="header" style={heading}>
                  {late ? 'Escalated · Build overdue' : 'Recovering · Build paused'}
                </Text>
                <Text style={body}>Registry timeout blocks 3 sessions.</Text>
                <Text style={muted}>Polo · 18 min blocked · Last attempt 09:42</Text>
                <Text style={muted}>{late ? 'Retry limit reached · Owner notified' : 'Automatic retry at 09:47'}</Text>
                {details && (
                  <Text style={body}>
                    Build, Test and Package share one registry connection. No files were published.
                  </Text>
                )}
                <Button variant="outline" onPress={() => setDetails(!details)}>
                  {details ? 'Hide details' : 'Details'}
                </Button>
              </View>
            </Panel>
          )}
        </View>
      </PoNativeProvider>
    </ScopedTheme>
  );
}
export const AttentionDecision = { render: () => <Blockers attention /> };
export const AttentionConflict = { render: () => <Blockers attention conflict /> };
export const TileShared = { render: () => <Blockers /> };
export const TileEscalated = { render: () => <Blockers late /> };
