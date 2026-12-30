import { storyTheme, StoryFrame } from '../../components/Story.fixture.tsx';
import { installHostWebPlugins } from '../../lib/pluginRegistry.ts';
import { LanguageSettings } from './LanguageSettings.tsx';
import { SettingsMenu } from './SettingsMenu.tsx';

/** Two language packs a computer contributes, so the page shows more than English. */
function installPacks(): void {
  installHostWebPlugins([
    {
      id: 'lang-vi',
      host: { locales: [{ name: 'vi', label: 'Vietnamese', nativeLabel: 'Tiếng Việt', messages: {} }] },
    },
    {
      id: 'lang-zh',
      host: { locales: [{ name: 'zh-CN', label: 'Chinese (Simplified)', nativeLabel: '简体中文', messages: {} }] },
    },
  ]);
}

/** The settings page as the person sees it: Language sits under This app, beside Hosts. */
function Page({ dark = false }: { dark?: boolean }) {
  installPacks();
  return (
    <div style={storyTheme(dark ? 'dark' : 'light')} className="min-h-screen w-screen bg-po-bg">
      <StoryFrame path="/settings/language" className="flex min-h-screen bg-po-bg">
        <SettingsMenu
          active="language"
          workspace="general"
          hosts={[{ id: 'local', name: 'This host' }]}
          canManageHosts
        />
        <div className="flex-1 px-8 py-10">
          <LanguageSettings />
        </div>
      </StoryFrame>
    </div>
  );
}

const meta = { title: 'Web/LanguageSettings', component: LanguageSettings, tags: ['style-system', 'mockup'] };
export default meta;

export const Playground = { render: () => <Page /> };
export const Dark = { render: () => <Page dark /> };
