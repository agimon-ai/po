import { useT } from '@agimon-ai/po-core/native';
import {
  Button,
  EmptyState,
  fontOf,
  Input,
  SegmentedControl,
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  StatusBadge,
} from '@agimon-ai/po-native-components';
import { Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { PluginEntry, PluginScope, PresetSummary } from './pluginModel';
import { StateRow } from './SettingsFields';
import { Group, SectionPage } from './SettingsScreen';

export interface PresetsScreenProps {
  scope: PluginScope;
  scopes: readonly PluginScope[];
  onScopeChange: (scope: PluginScope) => void;
  presets: readonly PresetSummary[];
  plugins: readonly PluginEntry[];
  status: 'loading' | 'ready' | 'error';
  error?: string;
  onRetry?: () => void;
  draft?: { name: string; error?: string };
  onDraftChange: (name: string) => void;
  onStartCreate: () => void;
  onCreate: () => void;
  onCancelCreate: () => void;
  /** Opens the preset's actions sheet (make default, rename, delete). */
  onOpenPreset: (preset: PresetSummary) => void;
  blocked?: { action: 'rename' | 'delete'; preset: string; references: readonly string[] };
  onDismissBlocked: () => void;
  conflict?: boolean;
  offline?: boolean;
}

const scopeKey = (scope: PluginScope) => `${scope.kind}:${scope.label}`;

/** Presets on the phone: groups of plugins for the selected computer or one workspace. */
export function PresetsScreen(props: PresetsScreenProps) {
  const t = useT();
  const { presets, scope, status } = props;
  const names = (preset: PresetSummary) =>
    preset.pluginIds.map((id) => props.plugins.find((plugin) => plugin.id === id)?.name ?? id).join(', ');
  return (
    <SectionPage
      lede={
        scope.kind === 'host'
          ? t(
              'native.presets.lede.host',
              'A preset is a group of plugins. New sessions on {host} start with your default.',
              {
                host: scope.host,
              },
            )
          : t(
              'native.presets.lede.workspace',
              'Presets for {label}. One with the same name as a computer preset replaces it here only.',
              { label: scope.label },
            )
      }
    >
      {props.scopes.length > 1 ? (
        <SegmentedControl
          accessibilityLabel={t('native.pluginCatalog.whereChangesApply', 'Where changes apply')}
          options={props.scopes.map((option) => ({
            value: scopeKey(option),
            label:
              option.kind === 'host'
                ? t('native.pluginCatalog.scope.host', 'All of {label}', { label: option.label })
                : t('native.pluginCatalog.scope.only', 'Only {label}', { label: option.label }),
          }))}
          value={scopeKey(scope)}
          onValueChange={(value) => {
            const next = props.scopes.find((option) => scopeKey(option) === value);
            if (next) props.onScopeChange(next);
          }}
        />
      ) : null}
      {props.conflict ? (
        <Text style={styles.note}>
          {t(
            'native.presets.conflict',
            'Your presets changed somewhere else, so Po reloaded them. Make your change again.',
          )}
        </Text>
      ) : null}

      {status === 'loading' ? (
        <Group label={t('native.presets.presets', 'Presets')}>
          <StateRow title={t('native.presets.loading', 'Loading presets')} />
        </Group>
      ) : status === 'error' ? (
        <Group label={t('native.presets.presets', 'Presets')}>
          <StateRow
            title={t('native.presets.error', "Presets didn't load")}
            description={props.error}
            onRetry={props.onRetry}
          />
        </Group>
      ) : (
        <Group label={t('native.presets.presets', 'Presets')}>
          {presets.length === 0 ? (
            <EmptyState
              size="compact"
              surface="plain"
              title={t('native.presets.empty.title', 'No presets here yet')}
              description={t(
                'native.presets.empty.description',
                '{label} uses the presets on {host}. Make one to give it its own.',
                {
                  label: scope.label,
                  host: scope.host,
                },
              )}
            />
          ) : (
            presets.map((preset, index) => (
              <Pressable
                key={preset.name}
                accessibilityRole="button"
                accessibilityHint={t('native.presets.rowHint', 'Shows make default, rename and delete')}
                disabled={props.offline}
                onPress={() => props.onOpenPreset(preset)}
                style={({ pressed }) => [
                  styles.row,
                  index < presets.length - 1 && styles.divider,
                  pressed && styles.pressed,
                ]}
              >
                <View style={styles.rowText}>
                  <View style={styles.titleLine}>
                    <Text style={styles.rowTitle}>{preset.name}</Text>
                    {preset.isDefault ? (
                      <StatusBadge tone="accent">{t('native.pluginDetail.yourDefault', 'Your default')}</StatusBadge>
                    ) : null}
                  </View>
                  <Text style={styles.rowValue}>
                    {preset.inherited
                      ? t('native.presets.fromHost', 'From {host}.', { host: scope.host })
                      : preset.overridesHost
                        ? t('native.presets.replaces', 'Replaces the {host} preset here.', { host: scope.host })
                        : preset.description}
                  </Text>
                  <Text style={styles.rowValue} numberOfLines={2}>
                    {preset.pluginIds.length === 0 ? t('native.presets.noPlugins', 'No plugins yet.') : names(preset)}
                  </Text>
                </View>
              </Pressable>
            ))
          )}
        </Group>
      )}

      {props.draft ? (
        <Group label={t('native.presets.newPreset', 'New preset')}>
          <View style={styles.form}>
            <Input
              value={props.draft.name}
              onChangeText={props.onDraftChange}
              placeholder={t('native.presets.namePlaceholder', 'Writing')}
              accessibilityLabel={t('native.presets.name', 'Preset name')}
              invalid={props.draft.error !== undefined}
              autoFocus
            />
            <Text style={props.draft.error ? styles.error : styles.rowValue}>
              {props.draft.error ?? t('native.presets.startsEmpty', 'It starts empty. Add plugins from their pages.')}
            </Text>
            <View style={styles.actions}>
              <Button variant="ghost" onPress={props.onCancelCreate}>
                {t('native.common.cancel', 'Cancel')}
              </Button>
              <Button variant="primary" onPress={props.onCreate}>
                {t('native.presets.create', 'Create')}
              </Button>
            </View>
          </View>
        </Group>
      ) : (
        <Button disabled={props.offline} onPress={props.onStartCreate}>
          {t('native.presets.newPreset', 'New preset')}
        </Button>
      )}

      <Sheet open={props.blocked !== undefined} onOpenChange={(open) => (open ? undefined : props.onDismissBlocked())}>
        <SheetContent>
          {props.blocked ? (
            <>
              <SheetHeader>
                <SheetTitle>
                  {t('native.presets.blocked.title', '{preset} is still in use', { preset: props.blocked.preset })}
                </SheetTitle>
              </SheetHeader>
              <SheetBody style={styles.form}>
                <SheetDescription>
                  {props.blocked.action === 'rename'
                    ? t(
                        'native.presets.blocked.rename',
                        "Po can't rename it while these point at it. Change them first, then try again.",
                      )
                    : t(
                        'native.presets.blocked.delete',
                        "Po can't delete it while these point at it. Change them first, then try again.",
                      )}
                </SheetDescription>
                {props.blocked.references.map((reference) => (
                  <Text key={reference} style={styles.reference}>
                    {`• ${reference}`}
                  </Text>
                ))}
              </SheetBody>
              <SheetFooter>
                <Button variant="primary" onPress={props.onDismissBlocked}>
                  {t('native.common.ok', 'OK')}
                </Button>
              </SheetFooter>
            </>
          ) : null}
        </SheetContent>
      </Sheet>
    </SectionPage>
  );
}

const styles = StyleSheet.create((theme) => {
  const sans = fontOf(theme.fontFamily.sans);
  const text = (size: 'sm' | 'base', color: string) => ({
    fontFamily: sans,
    fontSize: theme.fontSize[size],
    lineHeight: theme.lineHeightRelaxed[size],
    color,
  });
  return {
    note: { ...text('sm', theme.colors.dim), paddingHorizontal: theme.spacing(1) },
    row: { paddingHorizontal: theme.spacing(4), paddingVertical: theme.spacing(3), minHeight: 44 },
    divider: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.colors['border-soft'] },
    pressed: { backgroundColor: theme.colors['border-soft'] },
    rowText: { gap: 2 },
    titleLine: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2), flexWrap: 'wrap' },
    rowTitle: { ...text('base', theme.colors.hi), fontWeight: theme.fontWeight.medium },
    rowValue: text('sm', theme.colors.dim),
    error: text('sm', theme.colors.red),
    form: { gap: theme.spacing(3), padding: theme.spacing(4) },
    actions: { flexDirection: 'row', justifyContent: 'flex-end', gap: theme.spacing(2) },
    reference: text('base', theme.colors.text),
  };
});
