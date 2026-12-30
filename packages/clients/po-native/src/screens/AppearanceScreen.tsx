import { DEFAULT_BACKDROP_ID, NO_BACKDROP, t } from '@agimon-ai/po-core/native';
import { Button, fontOf, SegmentedControl, type SelectOption } from '@agimon-ai/po-native-components';
import { BUILTIN_THEMES } from '@agimon-ai/po-theme';
import {
  backdropId,
  HOST_SLOTS,
  hostSlotFillsForHost,
  resolveBackdrop,
  subscribeWebPluginRegistry,
  webPluginRegistryRevision,
} from '@agimon-ai/po-web-dashboard/core';
import type { SettingsConfigView, SettingsRepository } from '@agimon-ai/po-web-dashboard/types';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { type Appearance, nativePluginThemes } from '../app/appearance';
import { BACKDROP_KEY, setBackdropChoice } from '../app/backdropChoice';
import { useCachedRequest } from '../services/requestCache';
import { readSettingsConfig, writeSettingsValues } from '../services/settingsApi';
import { CardOption, Mono, Note, SelectRow, StateRow } from './SettingsFields';
import { ErrorLine, Group, SectionPage } from './SettingsScreen';

/*
 * How Po looks on this phone, in the web's three tabs. The theme is the phone's own; the background
 * is the computer's `web.backdrop`, shared with the web; the layout is `native.template` in Po's
 * config, globally or for one workspace, as the web's Template tab.
 */

const TEMPLATE_KEY = 'native.template';
/** The Template tab's target for the host default rather than one workspace. */
export const APPEARANCE_HOST_TARGET = 'host';
const HOST = APPEARANCE_HOST_TARGET;

export type AppearanceTab = 'theme' | 'background' | 'template';

/** Follow the phone, then each shipped theme under the scheme the app registers it as. Read at render to follow the language. */
function themes(): readonly { id: Appearance; title: string; detail?: string }[] {
  return [
    {
      id: 'system',
      title: t('native.appearance.system', 'Follow this phone'),
      detail: t('native.appearance.system.detail', 'Light by day, dark at night, as iOS decides.'),
    },
    ...BUILTIN_THEMES.map((theme) => ({ id: theme.scheme, title: theme.label })),
  ];
}

/** The name the Settings list shows for a choice. */
export function appearanceLabel(value: Appearance): string {
  return (
    themes().find((choice) => choice.id === value)?.title ??
    nativePluginThemes().find((theme) => `theme:${theme.name}` === value)?.label ??
    ''
  );
}

export interface AppearanceTemplate {
  id: string;
  label: string;
  description: string;
  translateCopy?: (t: (key: string, fallback: string) => string) => { label: string; description: string };
  pluginId: string;
}

/** One background the person can pick, named as the web names it. */
export interface AppearanceBackdrop {
  id: string;
  label: string;
  description?: string;
  /** A plugin's background, listed under From your plugins. */
  fromPlugin: boolean;
}

/** The Background tab: the host's one background, saved the moment a row is tapped. */
export interface AppearanceBackdropModel {
  backdrops: readonly AppearanceBackdrop[];
  /** The background showing now: the chosen one, else Po's eucalyptus, else `none`. */
  current: string;
  /** The chosen background's name when it is not installed, so another one shows. */
  missing?: string;
  busy: boolean;
  loaded: boolean;
  error?: string;
  onChoose: (id: string) => void;
  onRetry: () => void;
}

export interface AppearanceScreenProps {
  theme: Appearance;
  onTheme: (theme: Appearance) => void;
  backdrop: AppearanceBackdropModel;
  /** The tab shown first; Theme unless a story or deep link asks for another. */
  initialTab?: AppearanceTab;
  /** `host`, or the workspace id whose layout this page edits. */
  target: string;
  repositories: readonly SettingsRepository[];
  templates: readonly AppearanceTemplate[];
  /** The card shown as chosen: an unsaved pick, else the template in use. */
  choice?: string;
  /** The template the config names; absent means the automatic fallback. */
  configured?: string;
  origin: string;
  savedTo: string;
  busy: boolean;
  loaded: boolean;
  error?: string;
  onTarget: (target: string) => void;
  onChoose: (templateId: string) => void;
  onSetDefault: () => void;
  onFallback: () => void;
  onRetry: () => void;
}

/** Themes a plugin on one of the person's computers adds; they arrive as computers connect. */
function PluginThemes({ theme, onTheme }: Pick<AppearanceScreenProps, 'theme' | 'onTheme'>) {
  useSyncExternalStore(subscribeWebPluginRegistry, webPluginRegistryRevision);
  const fromPlugins = nativePluginThemes();
  if (fromPlugins.length === 0) return null;
  return (
    <Group
      label={t('native.appearance.fromPlugins', 'From your plugins')}
      hint={t('native.appearance.fromPlugins.hint', 'Themes a plugin on one of your computers adds.')}
    >
      {fromPlugins.map((option, index) => (
        <CardOption
          key={option.name}
          title={option.label}
          detail={
            option.scheme === 'dark'
              ? t('native.appearance.scheme.dark', 'Dark')
              : t('native.appearance.scheme.light', 'Light')
          }
          selected={`theme:${option.name}` === theme}
          onPress={() => onTheme(`theme:${option.name}`)}
          last={index === fromPlugins.length - 1}
        />
      ))}
    </Group>
  );
}

/** The Background tab: Po's eucalyptus, plain, then the backgrounds plugins add, one chosen for the host. */
function BackdropTab({ backdrop }: { backdrop: AppearanceBackdropModel }) {
  const { current, busy, loaded } = backdrop;
  const own = backdrop.backdrops.filter((option) => !option.fromPlugin);
  const fromPlugins = backdrop.backdrops.filter((option) => option.fromPlugin);
  if (!loaded)
    return (
      <Group label={t('native.appearance.background', 'Background')}>
        {backdrop.error ? (
          <StateRow
            title={t('native.appearance.background.readFailed', "Po couldn't read the background just now")}
            description={backdrop.error}
            onRetry={backdrop.onRetry}
          />
        ) : (
          <StateRow
            title={t('native.appearance.background.reading', 'Reading the background')}
            description={t('native.common.takesAMoment', 'This takes a moment.')}
          />
        )}
      </Group>
    );
  return (
    <>
      <Group
        label={t('native.appearance.background', 'Background')}
        hint={t(
          'native.appearance.background.hint',
          'One background behind every screen, shared with Po on the web for this computer. Saved when you tap it.',
        )}
      >
        {own.map((option) => (
          <CardOption
            key={option.id}
            title={option.label}
            {...(option.description ? { detail: option.description } : {})}
            selected={current === option.id}
            disabled={busy}
            onPress={() => backdrop.onChoose(option.id)}
          />
        ))}
        <CardOption
          title={t('native.appearance.background.plain', 'Plain')}
          detail={t('native.appearance.background.plainDetail', 'Just the theme colour.')}
          selected={current === NO_BACKDROP}
          disabled={busy}
          onPress={() => backdrop.onChoose(NO_BACKDROP)}
          last
        />
      </Group>
      {fromPlugins.length > 0 ? (
        <Group label={t('native.appearance.fromPlugins', 'From your plugins')}>
          {fromPlugins.map((option, index) => (
            <CardOption
              key={option.id}
              title={option.label}
              detail={
                <View style={styles.detail}>
                  {option.description ? <Text style={styles.dim}>{option.description}</Text> : null}
                  <Mono>{option.id}</Mono>
                </View>
              }
              selected={current === option.id}
              disabled={busy}
              onPress={() => backdrop.onChoose(option.id)}
              last={index === fromPlugins.length - 1}
            />
          ))}
        </Group>
      ) : null}
      {backdrop.missing === undefined ? null : (
        <Note>
          {t(
            'native.appearance.background.missing',
            'The chosen background is not installed here, so {name} shows instead.',
            { name: backdrop.missing },
          )}
        </Note>
      )}
      <ErrorLine>{backdrop.error}</ErrorLine>
    </>
  );
}

/** The Template tab: the phone layout for the host or one workspace, saved with Set as default. */
function TemplateTab(props: AppearanceScreenProps) {
  const { target, templates, choice, busy, loaded } = props;
  const targets: SelectOption[] = [
    { value: HOST, label: t('native.appearance.hostDefault', 'Host default') },
    ...props.repositories.map((repository) => ({
      value: repository.id,
      label: repository.name,
      detail: repository.path,
    })),
  ];
  return (
    <>
      <Group
        label={t('native.appearance.layout', 'Phone layout')}
        hint={t(
          'native.appearance.layout.hint',
          'The arrangement this app opens with. Set it for everyone, or let one workspace choose.',
        )}
      >
        <SelectRow
          title={t('native.appearance.appliesTo', 'Applies to')}
          value={target}
          options={targets}
          onValueChange={props.onTarget}
          disabled={busy}
          last={!loaded}
        />
        {loaded ? (
          templates.map((template, index) => (
            <CardOption
              key={template.id}
              title={template.translateCopy?.(t).label ?? template.label}
              detail={
                <View style={styles.detail}>
                  <Text style={styles.dim}>{template.translateCopy?.(t).description ?? template.description}</Text>
                  <Mono>{template.pluginId}</Mono>
                </View>
              }
              selected={choice === template.id}
              disabled={busy}
              onPress={() => props.onChoose(template.id)}
              last={index === templates.length - 1}
            />
          ))
        ) : props.error ? (
          <StateRow
            title={t('native.appearance.readFailed', "Po couldn't read the layout just now")}
            description={props.error}
            onRetry={props.onRetry}
          />
        ) : (
          <StateRow
            title={t('native.appearance.reading', 'Reading the layout')}
            description={t('native.common.takesAMoment', 'This takes a moment.')}
          />
        )}
      </Group>
      {loaded ? <ErrorLine>{props.error}</ErrorLine> : null}
      <View style={styles.actions}>
        <Button
          variant={choice !== undefined && choice !== props.configured ? 'primary' : 'outline'}
          size="sm"
          disabled={busy || !loaded || choice === undefined}
          loading={busy}
          loadingLabel={t('native.common.saving', 'Saving')}
          onPress={props.onSetDefault}
        >
          {t('native.appearance.setDefault', 'Set as default')}
        </Button>
        <Button variant="ghost" size="sm" disabled={busy || !loaded} onPress={props.onFallback}>
          {target === HOST
            ? t('native.appearance.useFallback', 'Use automatic fallback')
            : t('native.appearance.inherit', 'Inherit host default')}
        </Button>
      </View>
      <Note>
        {t('native.appearance.savedTo', 'Saved to')} <Mono>{props.savedTo}</Mono>.{' '}
        {t('native.appearance.currentlyUsing', 'Currently using {template} ({origin}).', {
          template: props.configured ?? t('native.appearance.fallback', 'automatic fallback'),
          origin: props.origin,
        })}
      </Note>
    </>
  );
}

/** The web's three Appearance tabs, as one segmented control above a single scrolling page. */
export function AppearanceScreen(props: AppearanceScreenProps) {
  const { theme } = props;
  const [tab, setTab] = useState<AppearanceTab>(props.initialTab ?? 'theme');
  const choices = themes();
  const tabs = [
    { value: 'theme', label: t('native.appearance.tab.theme', 'Theme') },
    { value: 'background', label: t('native.appearance.tab.background', 'Background') },
    { value: 'template', label: t('native.appearance.tab.template', 'Template') },
  ] as const;
  return (
    <SectionPage lede={t('native.appearance.lede', 'Choose how Po looks and which layout it opens with.')}>
      <SegmentedControl
        options={tabs}
        value={tab}
        onValueChange={(next) => setTab(next as AppearanceTab)}
        accessibilityLabel={t('native.appearance.tabs', 'Appearance section')}
        style={styles.tabs}
      />
      {tab === 'theme' ? (
        <>
          <Group
            label={t('native.appearance.theme', 'Theme')}
            hint={t('native.appearance.theme.hint', 'Applied at once and remembered on this phone.')}
          >
            {choices.map((option, index) => (
              <CardOption
                key={option.id}
                title={option.title}
                {...(option.detail ? { detail: option.detail } : {})}
                selected={option.id === theme}
                onPress={() => props.onTheme(option.id)}
                last={index === choices.length - 1}
              />
            ))}
          </Group>
          <PluginThemes theme={theme} onTheme={props.onTheme} />
        </>
      ) : tab === 'background' ? (
        <BackdropTab backdrop={props.backdrop} />
      ) : (
        <TemplateTab {...props} />
      )}
    </SectionPage>
  );
}

type Model = Omit<
  AppearanceScreenProps,
  'theme' | 'onTheme' | 'backdrop' | 'initialTab' | 'locale' | 'locales' | 'onLocale' | 'repositories' | 'templates'
>;

/**
 * Reads and writes one target's `native.template`. A read for a target the person has since left is
 * dropped, and a save names the hash of the target it read, so it never lands on another file.
 */
export function useAppearance(
  repositories: readonly SettingsRepository[],
  onSaved: () => void,
  hostId?: string,
): Model {
  const [target, setTarget] = useState(HOST);
  const [draft, setDraft] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [saveError, setSaveError] = useState<string>();
  const workspaceId = target === HOST ? undefined : target;
  const repoRoot = repositories.find((repository) => repository.id === workspaceId)?.path ?? '';
  // Without a host the calls take their two-argument form, which the phone-wide transport answers.
  const host = hostId === undefined ? ([] as const) : ([hostId] as const);
  // Each target keeps its last read: switching back shows it at once, and a save never blanks the page.
  const read = useCachedRequest<SettingsConfigView>(`appearance:${hostId ?? ''}:${workspaceId ?? ''}`, async () => {
    const result = await readSettingsConfig(
      [TEMPLATE_KEY],
      workspaceId === undefined ? undefined : { workspaceId, repoRoot },
      ...host,
    );
    if ('config' in result) return result.config;
    throw new Error(result.error);
  });
  const { reload } = read;
  useEffect(() => {
    void reload();
  }, [reload, repoRoot]);
  const config = read.data;
  const error = saveError ?? read.error;

  const save = (value: string | null) => {
    if (config === undefined || busy) return;
    const scope = workspaceId === undefined ? 'host' : 'repository';
    setBusy(true);
    setSaveError(undefined);
    void writeSettingsValues(
      { repoRoot, scope, edits: [{ keyPath: ['native', 'template'], value }], expectedHash: config.hashes[scope] },
      workspaceId,
      ...host,
    ).then((written) => {
      if ('error' in written) {
        setBusy(false);
        setSaveError(written.error);
        return;
      }
      onSaved();
      // The choice stays drawn until the saved file is read back with its new hash.
      void reload().finally(() => {
        setDraft(undefined);
        setBusy(false);
      });
    });
  };

  const view = config?.values[TEMPLATE_KEY];
  const choice = draft ?? view?.value;
  return {
    target,
    ...(choice === undefined ? {} : { choice }),
    ...(view?.value === undefined ? {} : { configured: view.value }),
    origin: view?.origin ?? 'default',
    savedTo: workspaceId === undefined ? '~/.po/config.yaml' : `${config?.repoRoot || repoRoot}/.po/config.yaml`,
    busy,
    loaded: config !== undefined,
    ...(error === undefined ? {} : { error }),
    onTarget: (next) => {
      setTarget(next);
      setDraft(undefined);
    },
    onChoose: setDraft,
    onSetDefault: () => {
      if (choice !== undefined) save(choice);
    },
    onFallback: () => save(null),
    onRetry: () => void reload(),
  };
}

/** How a background names itself: Po's own by name, a plugin's by its fill `data`, else by its id. */
function describeBackdrop(fill: { pluginId: string; id: string; data?: unknown }): {
  label: string;
  description?: string;
} {
  if (backdropId(fill) === DEFAULT_BACKDROP_ID)
    return {
      label: t('native.appearance.background.eucalyptus', 'Po eucalyptus'),
      description: t(
        'native.appearance.background.eucalyptusDetail',
        'Po in the outback gum bush, painted in watercolour and ink.',
      ),
    };
  const data = (typeof fill.data === 'object' && fill.data !== null ? fill.data : {}) as Record<string, unknown>;
  return {
    label: typeof data.label === 'string' ? data.label : backdropId(fill),
    ...(typeof data.description === 'string' ? { description: data.description } : {}),
  };
}

/**
 * Reads and writes the host's `web.backdrop`, the background the web's Background tab sets. A pick saves at
 * once against the hash it read, and the app's backdrop switches as soon as the write lands.
 */
export function useAppearanceBackdrop(hostId?: string): AppearanceBackdropModel {
  useSyncExternalStore(subscribeWebPluginRegistry, webPluginRegistryRevision);
  const [busy, setBusy] = useState(false);
  const [saveError, setSaveError] = useState<string>();
  const host = hostId === undefined ? ([] as const) : ([hostId] as const);
  const read = useCachedRequest<SettingsConfigView>(`appearance-backdrop:${hostId ?? ''}`, async () => {
    const result = await readSettingsConfig([BACKDROP_KEY], undefined, ...host);
    if ('config' in result) return result.config;
    throw new Error(result.error);
  });
  const { reload } = read;
  useEffect(() => {
    void reload();
  }, [reload]);
  const config = read.data;
  const configured = config?.values[BACKDROP_KEY]?.value;
  // A read from this page also keeps the drawn background current, such as after a change on the web.
  useEffect(() => {
    if (config !== undefined) setBackdropChoice(configured, hostId);
  }, [config, configured, hostId]);
  const fills = hostSlotFillsForHost(HOST_SLOTS.backdrop, hostId).filter((fill) => fill.component !== undefined);
  const shown = resolveBackdrop(fills, configured);
  const current = shown === undefined ? NO_BACKDROP : backdropId(shown);
  const seen = new Set<string>();
  const backdrops = fills.flatMap((fill): AppearanceBackdrop[] => {
    const id = backdropId(fill);
    if (seen.has(id)) return [];
    seen.add(id);
    return [{ id, ...describeBackdrop(fill), fromPlugin: id !== DEFAULT_BACKDROP_ID }];
  });
  const missing =
    configured !== undefined && configured !== NO_BACKDROP && configured !== current
      ? shown === undefined
        ? t('native.appearance.background.plainOne', 'the plain one')
        : describeBackdrop(shown).label
      : undefined;
  const error = saveError ?? read.error;

  const choose = (id: string) => {
    if (config === undefined || busy || id === current) return;
    setBusy(true);
    setSaveError(undefined);
    void writeSettingsValues(
      {
        repoRoot: '',
        scope: 'host',
        edits: [{ keyPath: ['web', 'backdrop'], value: id }],
        expectedHash: config.hashes.host,
      },
      undefined,
      ...host,
    )
      .then((written) => {
        if ('error' in written) {
          setSaveError(written.error);
          setBusy(false);
          return;
        }
        setBackdropChoice(id, hostId);
        void reload().finally(() => setBusy(false));
      })
      .catch((cause: unknown) => {
        setSaveError(cause instanceof Error ? cause.message : String(cause));
        setBusy(false);
      });
  };

  return {
    backdrops,
    current,
    ...(missing === undefined ? {} : { missing }),
    busy,
    loaded: config !== undefined,
    ...(error === undefined ? {} : { error }),
    onChoose: choose,
    onRetry: () => void reload(),
  };
}

const styles = StyleSheet.create((theme) => ({
  detail: { gap: 2 },
  dim: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeightRelaxed.sm,
    color: theme.colors.dim,
  },
  actions: { flexDirection: 'row', gap: theme.spacing(2), paddingHorizontal: theme.spacing(1) },
  tabs: { marginHorizontal: theme.spacing(1) },
}));
