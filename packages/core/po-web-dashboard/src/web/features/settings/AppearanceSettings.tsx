import { useT } from '@agimon-ai/po-core/web';
import { BUILTIN_THEMES, type ThemeConfig } from '@agimon-ai/po-theme';
import {
  CheckIcon,
  RadioGroup,
  RadioGroupCard,
  SettingsDescription,
  SettingsHeader,
  SettingsPage,
  SettingsSection,
  SettingsSectionDescription,
  SettingsSectionHeader,
  SettingsSectionTitle,
  SettingsTitle,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';

import { pluginThemes } from '../../lib/pluginRegistry';
import { isHexTheme } from '../../lib/pluginThemes';
import { useDashboardState } from '../../stores/dashboardStateStore';
import { selectTheme, themeStore } from '../../stores/themeStore';
import { useWebPluginRegistry } from '../../stores/useWebPluginRegistry';
import { BackdropSettings } from './BackdropSettings';
import { TemplateSettings } from './TemplateSettings';

type AppearanceTab = 'theme' | 'background' | 'template';

const APPEARANCE_TABS: readonly AppearanceTab[] = ['theme', 'background', 'template'];

/** Matches the tab triggers on the other tabbed settings pages. */
const TAB_CLASS = 'h-8 rounded-md px-3 text-po-hi data-[state=active]:font-medium';

/**
 * Every tab stays mounted and only the active one shows, so a layout still loading or a draft not yet
 * saved survives a switch to Theme and back.
 */
const PANEL_CLASS = 'flex flex-col gap-8 data-[state=inactive]:hidden';

function isAppearanceTab(value: string): value is AppearanceTab {
  return (APPEARANCE_TABS as readonly string[]).includes(value);
}

/** The accents a swatch previews, in the order the bar shows them. */
const SWATCH_ACCENTS = ['blue', 'green', 'yellow', 'red', 'magenta', 'cyan'] as const;

/** The scheme is a theme field; its words are display copy. */
function schemeLabel(t: ReturnType<typeof useT>, scheme: ThemeConfig['scheme']): string {
  if (scheme === 'dark') return t('webDashboard.settings.appearance.scheme.dark', 'dark');
  if (scheme === 'light') return t('webDashboard.settings.appearance.scheme.light', 'light');
  return scheme;
}

/** A miniature of the cockpit in the theme's own colours, drawn from its tokens rather than the page's. */
function ThemeSwatch({ theme }: { theme: ThemeConfig }) {
  const { tokens } = theme;
  return (
    <div
      aria-hidden
      className="flex h-[74px] w-full overflow-hidden rounded border"
      style={{ backgroundColor: tokens.bg, borderColor: tokens.border }}
    >
      <div className="flex w-[34%] flex-col gap-1 p-1.5" style={{ backgroundColor: tokens.rail }}>
        <span className="h-[7px] w-full rounded-sm" style={{ backgroundColor: tokens.selected }} />
        <span className="h-[7px] w-3/4 rounded-sm" style={{ backgroundColor: tokens.panel }} />
        <span className="h-[7px] w-3/4 rounded-sm" style={{ backgroundColor: tokens.panel }} />
      </div>
      <div className="flex flex-1 flex-col justify-between p-1.5">
        <div className="flex flex-col gap-1">
          <span className="h-[5px] w-2/3 rounded-sm" style={{ backgroundColor: tokens.text }} />
          <span className="h-[5px] w-1/2 rounded-sm" style={{ backgroundColor: tokens.dim }} />
        </div>
        <div className="flex gap-1">
          {SWATCH_ACCENTS.map((accent) => (
            <span key={accent} className="h-2 w-2 rounded-full" style={{ backgroundColor: tokens[accent] }} />
          ))}
        </div>
      </div>
    </div>
  );
}

/** One group of theme cards; picking any card applies it at once. */
function ThemeGroup({
  label,
  testId,
  themes,
  current,
}: {
  label: string;
  testId: string;
  themes: readonly ThemeConfig[];
  current: string;
}) {
  const t = useT();
  return (
    <RadioGroup
      aria-label={label}
      data-testid={testId}
      className="grid grid-cols-1 gap-3 @md:grid-cols-2 @2xl:grid-cols-3"
      value={current}
      onValueChange={selectTheme}
    >
      {themes.map((theme) => {
        const selected = theme.name === current;
        return (
          <RadioGroupCard
            key={theme.name}
            value={theme.name}
            data-testid={`theme-${theme.name}`}
            data-selected={selected}
            className="flex flex-col gap-3 rounded-lg p-3"
          >
            <ThemeSwatch theme={theme} />
            <span className="flex items-center gap-2">
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-base font-semibold text-po-hi">{theme.label}</span>
                <span className="text-sm text-po-dim first-letter:uppercase">
                  {/* The phone derives its palette from hex colours, so other CSS colours stay on the web. */}
                  {isHexTheme(theme)
                    ? schemeLabel(t, theme.scheme)
                    : t('webDashboard.settings.appearance.webOnly', '{scheme}, web only', {
                        scheme: schemeLabel(t, theme.scheme),
                      })}
                </span>
              </span>
              {selected ? <CheckIcon className="size-4 shrink-0 text-po-green" /> : null}
            </span>
          </RadioGroupCard>
        );
      })}
    </RadioGroup>
  );
}

/**
 * The appearance page, in three tabs: the colour theme, the background, and the
 * layout template Po opens with. A theme applies at once and is remembered per browser; a
 * background applies at once and is saved to the global Po config; a layout
 * is saved to the host Po config and needs an explicit save, because switching
 * it reloads the dashboard.
 */
export function AppearanceSettings({ isSignedInWorkerOrigin = false }: { isSignedInWorkerOrigin?: boolean }) {
  const t = useT();
  const current = useStore(themeStore, (state) => state.name);
  useWebPluginRegistry();
  const [tab, setTab] = useDashboardState<AppearanceTab>('appearance/tab', 'theme');
  const builtInThemes = BUILTIN_THEMES.map((theme) => ({
    ...theme,
    label:
      theme.name === 'po-one-light'
        ? t('webDashboard.settings.appearance.bloom', 'Po Bloom (light)')
        : t('webDashboard.settings.appearance.nord', 'Po Nord (dark)'),
  }));
  // A language pack can rename a plugin's theme; the theme's own label is the English.
  const fromPlugins = pluginThemes().map(({ pluginId, theme }) => ({
    ...theme,
    label: t(`plugin.${pluginId}.themes.${theme.name}.label`, theme.label),
  }));
  return (
    <SettingsPage data-testid="appearance-settings">
      <SettingsHeader>
        <SettingsTitle>{t('webDashboard.settings.appearance.title', 'Appearance')}</SettingsTitle>
        <SettingsDescription>
          {t('webDashboard.settings.appearance.description', 'Choose how Po looks and which layout it opens with.')}
        </SettingsDescription>
      </SettingsHeader>
      <Tabs
        value={tab}
        onValueChange={(value) => setTab(isAppearanceTab(value) ? value : 'theme')}
        className="flex min-w-0 flex-col gap-6"
      >
        <TabsList
          aria-label={t('webDashboard.settings.appearance.tabs', 'Appearance sections')}
          className="gap-2 self-start"
          data-testid="appearance-tabs"
        >
          <TabsTrigger value="theme" data-testid="appearance-tab-theme" className={TAB_CLASS}>
            {t('webDashboard.settings.appearance.tabTheme', 'Theme')}
          </TabsTrigger>
          <TabsTrigger value="background" data-testid="appearance-tab-background" className={TAB_CLASS}>
            {t('webDashboard.settings.appearance.tabBackground', 'Background')}
          </TabsTrigger>
          <TabsTrigger value="template" data-testid="appearance-tab-template" className={TAB_CLASS}>
            {t('webDashboard.settings.appearance.tabTemplate', 'Template')}
          </TabsTrigger>
        </TabsList>
        <TabsContent forceMount value="theme" className={PANEL_CLASS} data-testid="appearance-theme-tab">
          <SettingsSection className="@container">
            <SettingsSectionHeader>
              <SettingsSectionTitle>
                {t('webDashboard.settings.appearance.theme', 'Theme')}{' '}
                <span className="text-sm font-normal text-po-dim">
                  · {t('webDashboard.settings.scope.thisBrowser', 'This browser')}
                </span>
              </SettingsSectionTitle>
              <SettingsSectionDescription>
                {t(
                  'webDashboard.settings.appearance.themeScopeDetail',
                  'Applies straight away and stays remembered in this browser.',
                )}
              </SettingsSectionDescription>
            </SettingsSectionHeader>
            <ThemeGroup
              label={t('webDashboard.settings.appearance.theme', 'Theme')}
              testId="theme-list"
              themes={builtInThemes}
              current={current}
            />
            {fromPlugins.length > 0 ? (
              <>
                <SettingsSectionTitle>
                  {t('webDashboard.settings.appearance.fromPlugins', 'From your plugins')}
                </SettingsSectionTitle>
                <ThemeGroup
                  label={t('webDashboard.settings.appearance.pluginThemes', 'Themes from your plugins')}
                  testId="plugin-theme-list"
                  themes={fromPlugins}
                  current={current}
                />
              </>
            ) : null}
          </SettingsSection>
        </TabsContent>
        <TabsContent forceMount value="background" className={PANEL_CLASS} data-testid="appearance-background-tab">
          <BackdropSettings isSignedInWorkerOrigin={isSignedInWorkerOrigin} />
        </TabsContent>
        <TabsContent forceMount value="template" className={PANEL_CLASS} data-testid="appearance-template-tab">
          <TemplateSettings isSignedInWorkerOrigin={isSignedInWorkerOrigin} />
        </TabsContent>
      </Tabs>
    </SettingsPage>
  );
}
