import { useT, type WebPluginSlotProps } from '@agimon-ai/po-core/native';
import { Badge, Button, fontOf, Panel } from '@agimon-ai/po-native-components';
import { Text, View } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';

import type { BlockerRequestProps } from '../../../../types/homeBlocker';
import type {} from '../../../../types/unistyles.native';
import { presentation, useBlockers } from '../_lib/useBlockers';
export function BlockersTile(props: WebPluginSlotProps & BlockerRequestProps) {
  return <Cards {...props} attention={false} />;
}
export function BlockerDecisions(props: WebPluginSlotProps & BlockerRequestProps) {
  return <Cards {...props} attention />;
}
function Cards(props: WebPluginSlotProps & BlockerRequestProps & { attention: boolean }) {
  const t = useT();
  const model = useBlockers(props, props.attention);
  const { theme } = useUnistyles();
  const body = { color: theme.colors.text, fontSize: theme.fontSize.base, lineHeight: theme.lineHeightRelaxed.base };
  const muted = { ...body, color: theme.colors.dim };
  const focus = model.focus;
  if (focus) {
    if (focus.loading) return null;
    const { item, changed } = focus;
    const title = changed
      ? t('blocker.ui.changed', 'This request changed')
      : t('blocker.ui.unavailable', 'This request is unavailable.');
    return (
      <View style={styles.stack}>
        <Text style={styles.heading} accessibilityRole="header">
          {t('blocker.ui.heading', 'Blocker details')}
        </Text>
        <Panel>
          <View style={styles.stack}>
            {item ? (
              <>
                {item.canResolve && <Badge tone="magenta">{t('blocker.ui.needs', 'Needs you')}</Badge>}
                <Text accessibilityRole="header" style={styles.title}>
                  {item.decision || item.action}
                </Text>
                <Text style={styles.body}>{item.owner}</Text>
                <View style={styles.draft}>
                  <Text style={styles.title}>
                    {t('blocker.ui.revision', 'Revision')} {item.revision}
                  </Text>
                  {item.decision && <Text style={styles.body}>{item.action}</Text>}
                </View>
                {item.impact && <Text style={styles.body}>{item.impact}</Text>}
                <Text style={styles.body}>
                  {t(
                    'blocker.ui.safe',
                    'Opening this request does not approve it. Resolving a blocker is not an approval.',
                  )}
                </Text>
                {model.notice && <Text style={styles.body}>{model.notice}</Text>}
                {item.canResolve && (
                  <Button variant="primary" disabled={model.busy} onPress={() => void model.act(item, 'resolve')}>
                    {t('blocker.ui.resolve', 'Resolve')}
                  </Button>
                )}
              </>
            ) : (
              <>
                <Text accessibilityRole="header" style={styles.title}>
                  {title}
                </Text>
                {changed && (
                  <Text accessibilityLiveRegion="polite" style={styles.body}>
                    {t('blocker.ui.changedBody', 'Nothing was sent. Refresh to review the latest draft.')}
                  </Text>
                )}
                {model.notice && <Text style={styles.body}>{model.notice}</Text>}
                <Button variant="primary" disabled={model.busy} onPress={() => void model.reload()}>
                  {t('blocker.ui.reload', 'Refresh request')}
                </Button>
              </>
            )}
          </View>
        </Panel>
        <Button variant="ghost" onPress={model.back}>
          {t('blocker.ui.back', '← Back to blockers')}
        </Button>
      </View>
    );
  }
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

const styles = StyleSheet.create((theme) => ({
  stack: { padding: theme.spacing(4), gap: theme.spacing(3) },
  draft: { padding: theme.spacing(3), gap: theme.spacing(2), backgroundColor: theme.colors.bg },
  heading: {
    fontFamily: fontOf(theme.fontFamily.sans),
    color: theme.colors.hi,
    fontSize: theme.fontSize['2xl'],
    fontWeight: theme.fontWeight.semibold,
  },
  title: {
    fontFamily: fontOf(theme.fontFamily.sans),
    color: theme.colors.hi,
    fontSize: theme.fontSize.lg,
    fontWeight: theme.fontWeight.semibold,
  },
  body: {
    fontFamily: fontOf(theme.fontFamily.sans),
    color: theme.colors.text,
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeightRelaxed.base,
  },
}));
