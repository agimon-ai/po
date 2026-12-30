import { ActivityIcon, ArrowLeftIcon, Button, MicIcon, ShrinkIcon, TaskIcon } from '@agimon-ai/po-web-components';

import { StoryFrame, storyTheme } from '../../components/Story.fixture.tsx';
import { installHostWebPlugins } from '../../lib/pluginRegistry.ts';
import { dashboardStateFor, resetDashboardState } from '../../stores/dashboardStateStore.ts';
import { ProviderSettings } from './ProviderSettings.tsx';
import { providers, seedSettingsStory } from './settings.fixture.ts';
import { SettingsMenu } from './SettingsMenu.tsx';

/**
 * The approved settings design for the Providers page, rendered with the real
 * menu and page over a representative slice of Pi's catalog. The top bar is a
 * story copy: the real one belongs to the template layer and has its own story.
 */

type Scheme = 'light' | 'dark';

/** The icons these packages set on their own sections. */
const PLUGIN_SECTIONS = [
  { id: 'planning', icon: TaskIcon },
  { id: 'autocompact', icon: ShrinkIcon },
  { id: 'voice', icon: MicIcon },
  { id: 'metrics', icon: ActivityIcon },
];

function seed({
  list = providers,
  query = '',
  response = { providers: list },
}: {
  list?: typeof providers;
  query?: string;
  response?: unknown;
}): void {
  resetDashboardState();
  seedSettingsStory({ 'GET /api/plugins/po/providers': response });
  installHostWebPlugins(
    PLUGIN_SECTIONS.map(({ id, icon }) => ({
      id,
      host: { settingsSections: [{ id, label: id, detail: '', icon, fields: [] }] },
    })),
  );
  dashboardStateFor('providers/filter', '').setState(() => query);
}

function ProvidersDesign({ scheme = 'light' }: { scheme?: Scheme }) {
  return (
    <StoryFrame path="/settings/providers" className="h-screen w-screen min-w-0">
      <div
        style={storyTheme(scheme)}
        className="flex h-full min-w-0 flex-col overflow-hidden bg-po-bg font-sans text-po-text"
      >
        <header className="grid shrink-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-2 border-b border-po-border px-3 py-2 sm:h-14 sm:px-6 sm:py-0">
          <h1 className="order-1 min-w-0 truncate text-xl font-semibold text-po-hi sm:order-none">Settings</h1>
          <Button variant="outline" size="sm" className="order-2 gap-1.5 sm:order-none sm:justify-self-end">
            <ArrowLeftIcon aria-hidden className="size-3.5" />
            <span className="sm:hidden">Back</span>
            <span className="hidden sm:inline">Back to session</span>
          </Button>
        </header>
        <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
          <SettingsMenu active="providers" workspace="general" />
          <section className="min-w-0 flex-1 overflow-y-auto px-8 py-10">
            <div className="mx-auto flex w-full max-w-5xl flex-col gap-8">
              <ProviderSettings />
            </div>
          </section>
        </div>
      </div>
    </StoryFrame>
  );
}

export const meta = { title: 'Web/Settings/Providers design', component: ProvidersDesign, tags: ['style-system'] };
export default meta;

export const Playground = {
  render: () => {
    seed({});
    return <ProvidersDesign />;
  },
};
export const Dark = {
  render: () => {
    seed({});
    return <ProvidersDesign scheme="dark" />;
  },
};
export const NothingConnected = {
  render: () => {
    seed({ list: providers.map((provider) => ({ ...provider, authenticated: undefined })) });
    return <ProvidersDesign />;
  },
};
export const NoMatch = {
  render: () => {
    seed({ query: 'claude' });
    return <ProvidersDesign />;
  },
};
export const Unavailable = {
  render: () => {
    seed({
      response: Response.json({ error: 'Provider settings are temporarily unavailable.' }, { status: 503 }),
    });
    return <ProvidersDesign />;
  },
};
