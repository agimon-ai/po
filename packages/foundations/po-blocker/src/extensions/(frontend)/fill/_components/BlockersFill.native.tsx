import { useT, type WebPluginSlotProps } from '@agimon-ai/po-core/native';
import { Button, Panel } from '@agimon-ai/po-native-components';
import { Text, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';

import type {} from '../../../../types/unistyles.native';
import { presentation, useBlockers } from '../_lib/useBlockers';
export function BlockersTile(props: WebPluginSlotProps) {
  return <Cards {...props} attention={false} />;
}
export function BlockerDecisions(props: WebPluginSlotProps) {
  return <Cards {...props} attention />;
}
function Cards(props: WebPluginSlotProps & { attention: boolean }) {
  const t = useT();
  const model = useBlockers(props, props.attention);
  const { theme } = useUnistyles();
  const body = { color: theme.colors.text, fontSize: theme.fontSize.base, lineHeight: theme.lineHeightRelaxed.base };
  const muted = { ...body, color: theme.colors.dim };
  return (
    <>
      {model.warning && (
        <>
          <Text style={body}>{model.warning}</Text>
          <Button onPress={() => void model.refresh()} disabled={model.busy} variant="outline">
            {t('blocker.ui.refresh', 'Refresh')}
          </Button>
        </>
      )}
      {model.notice && <Text style={body}>{model.notice}</Text>}
      {model.items.map((item) => {
        const view = presentation(item);
        const expanded = model.details?.id === item.id;
        return (
          <Panel key={item.id}>
            <View style={{ gap: theme.spacing(2) }}>
              <Text accessibilityRole="header" style={{ ...body, fontWeight: '600' }}>
                {view.heading}
              </Text>
              {view.impact && <Text style={body}>{view.impact}</Text>}
              {!props.attention && (
                <>
                  <Text style={muted}>{view.summary}</Text>
                  <Text style={muted}>{view.retry}</Text>
                </>
              )}
              {expanded && (
                <Text style={body}>{model.details?.lines.join('\n') || t('blocker.ui.empty', 'No activity yet.')}</Text>
              )}
              <Button onPress={() => void model.act(item, 'details')} disabled={model.busy} variant="outline">
                {expanded ? t('blocker.ui.hide', 'Hide details') : t('blocker.ui.details', 'Details')}
              </Button>
              {expanded && item.canRetry && (
                <Button onPress={() => void model.act(item, 'retryNow')} disabled={model.busy} variant="outline">
                  {t('blocker.ui.retry', 'Retry now')}
                </Button>
              )}
              {expanded && item.canResolve && (
                <Button onPress={() => void model.act(item, 'resolve')} disabled={model.busy} variant="primary">
                  {t('blocker.ui.resolve', 'Resolve')}
                </Button>
              )}
            </View>
          </Panel>
        );
      })}
    </>
  );
}
