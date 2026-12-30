import { Badge, Button, ModelChoice, Panel, Switch, fontOf } from '@agimon-ai/po-native-components';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type {} from '../../../../types/unistyles.native.d';
import { workspaceTitle, type StoryControls } from './storySettings';
export function StorySettingsView({ d }: { d: StoryControls }) {
  const t = d.translate ?? ((_key: string, copy: string) => copy);
  const timing = [t('reviews.story.automatic', 'Once per changed component'), t('reviews.story.demand', 'On demand')];
  return (
    <View style={[styles.screen, styles.content]}>
      <Text accessibilityRole="header" style={styles.title}>
        Reviews
      </Text>
      {d.gate ? (
        <Panel style={styles.panel}>
          <Text style={styles.label}>{d.gate[0]}</Text>
          <Text style={styles.dim}>{d.gate[1]}</Text>
          {d.gate.slice(2).map((label) => (
            <Button size="lg" key={label} onPress={() => d.proceed(label)}>
              {label}
            </Button>
          ))}
        </Panel>
      ) : d.readOnly ? (
        <>
          <Text style={styles.label}>{workspaceTitle}</Text>
          {!d.rows.length ? (
            <Panel style={styles.panel}>
              <Text style={styles.label}>No active workspaces</Text>
              <Text style={styles.dim}>Start a session on this computer to see its review settings here.</Text>
            </Panel>
          ) : (
            d.rows.map(({ name, details, chain }) => (
              <Panel key={name} style={styles.panel}>
                <Text style={styles.label}>{name}</Text>
                <Text style={styles.dim}>{details}</Text>
                <Text style={styles.body}>{chain}</Text>
              </Panel>
            ))
          )}
          {d.retryRows && (
            <Button size="lg" onPress={d.retryRows}>
              Retry
            </Button>
          )}
          <Button size="lg" onPress={() => d.proceed('Edit')}>
            Edit this computer
          </Button>
        </>
      ) : (
        <>
          <View style={styles.row}>
            <View style={styles.grow}>
              <Text style={styles.label}>{t('reviews.story.title', 'Story review')}</Text>
              <Text style={styles.dim}>{d.scope}</Text>
            </View>
            <Switch
              accessibilityLabel={t('reviews.story.title', 'Story review')}
              value={d.enabled}
              disabled={d.busy}
              onValueChange={d.setEnabled}
            />
          </View>
          <Text style={styles.body}>
            {t('reviews.story.description', 'Check rendered stories against your design guidelines.')}
          </Text>
          <Panel style={styles.panel}>
            <Text style={styles.label}>
              {t('reviews.story.timing', 'Review timing')}
              {(d.timingInherited ?? d.inherited) ? ' · Default' : ''}
            </Text>
            <View style={styles.row}>
              {timing.map((label, i) => (
                <Button
                  key={label}
                  style={styles.grow}
                  size="lg"
                  disabled={d.busy}
                  accessibilityState={{ selected: i === d.trigger }}
                  variant={i === d.trigger ? 'outline' : 'ghost'}
                  onPress={() => d.setTrigger(i)}
                >
                  {i === d.trigger ? '✓ ' : ''}
                  {label}
                </Button>
              ))}
            </View>
            <View style={styles.divider}>
              <View style={styles.row}>
                <Text style={styles.dim}>{t('reviews.reviewer', 'Reviewer')}</Text>
                {!d.missing && !d.offline && <Badge tone="green">{t('reviews.story.accepts', 'Accepts images')}</Badge>}
              </View>
              <ModelChoice
                label={t('reviews.reviewer', 'Reviewer')}
                value={d.reviewer}
                tiers={d.tiers}
                models={d.models}
                hasThinking={false}
                inheritLabel={t('reviews.automatic', 'Automatic')}
                overridden={d.reviewer !== null}
                disabled={d.busy || d.missing}
                defaultOpen={d.initiallyOpen}
                onReset={() => d.setReviewer(null)}
                onEditTiers={d.onEditTiers}
                onChange={({ model }) => d.setReviewer(model)}
              />
            </View>
          </Panel>
          {d.message && (
            <Text accessibilityRole="alert" style={styles.label}>
              {d.message}
            </Text>
          )}
          {d.disclosure && (
            <View style={styles.group}>
              <Text style={styles.body}>{d.disclosure}</Text>
            </View>
          )}
          {!d.enabled && !d.message && (
            <Text style={styles.body}>Saving stops reviews in all workspaces on this computer.</Text>
          )}
          {!d.enabled && d.missing && !d.previewError && (
            <Button disabled={d.busy} size="lg" onPress={() => d.proceed('Retry')}>
              {t('reviews.story.check', 'Check again')}
            </Button>
          )}
          {d.saved ? (
            <Text style={styles.label}>Saved</Text>
          ) : d.previewError || (d.enabled && d.missing) ? (
            <Button size="lg" variant="primary" disabled={d.busy} onPress={() => d.proceed('Retry')}>
              {t('reviews.story.check', 'Check again')}
            </Button>
          ) : (
            <Button size="lg" variant="primary" disabled={d.busy || d.blocked} onPress={d.save}>
              {d.action}
            </Button>
          )}
          <Button size="lg" variant="ghost" disabled={d.busy || (d.inherited && !d.enabled)} onPress={d.reset}>
            {t('reviews.story.reset', 'Reset to inherited')}
          </Button>
          <Button size="lg" disabled={d.busy} onPress={() => d.showWorkspaces()}>
            Active workspaces · Read-only
          </Button>
        </>
      )}
    </View>
  );
}
const styles = StyleSheet.create((theme) => ({
  screen: { flexGrow: 1, backgroundColor: theme.colors.bg },

  content: { padding: theme.spacing(4), gap: theme.spacing(3) },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: theme.spacing(2) },
  grow: { flex: 1 },
  group: { gap: theme.spacing(1) },
  panel: { padding: theme.spacing(3), gap: theme.spacing(2) },
  divider: { borderTopWidth: 1, borderColor: theme.colors.border, paddingTop: theme.spacing(2), gap: theme.spacing(1) },
  title: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xl,
    fontWeight: '600',
    color: theme.colors.hi,
  },
  label: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: '600',
    color: theme.colors.hi,
  },
  body: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    color: theme.colors.text,
  },
  dim: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
}));
