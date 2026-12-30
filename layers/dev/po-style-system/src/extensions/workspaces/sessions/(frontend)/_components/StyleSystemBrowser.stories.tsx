import { bindSessionApiWorkspace } from '@agimon-ai/po-core/web';
import { builtinTheme, themeCssText } from '@agimon-ai/po-theme';
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { useState } from 'react';

import type { StyleSystemCatalogView } from '../../../../../types/styleSystemCatalog';
import { ComponentPicker, PickerImage } from './ComponentPicker';
import { RENDER_IMAGES } from './renderImageFixtures';
import { StyleSystemBrowser } from './StyleSystemBrowser';

const DISCOVERY_FAILED = 'style-system-discovery-failed';

/** Only the DiscoveryFailed session's catalog request fails; every other request uses the real fetch. */
const realFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = String(input instanceof Request ? input.url : input);
  return url.includes(DISCOVERY_FAILED) && url.includes('/catalog')
    ? Promise.resolve(
        new Response(JSON.stringify({ error: "ENOENT: no such file or directory, scandir 'apps/missing'" }), {
          status: 400,
        }),
      )
    : realFetch(input, init);
};
bindSessionApiWorkspace(() => 'story-workspace');

const meta = { title: 'StyleSystem/Browser', component: StyleSystemBrowser, tags: ['style-system', 'mockup'] };
export default meta;

const catalog: StyleSystemCatalogView = {
  projects: [
    {
      appPath: 'apps/dashboard',
      configPath: 'apps/dashboard/style-system.config.yaml',
      preset: 'web-app',
      settings: { colorScheme: 'dark', viewport: { width: 1280, height: 800 } },
      provenance: { presets: ['web-app'] },
    },
    {
      appPath: 'packages/native-ui',
      configPath: 'packages/native-ui/style-system.config.yaml',
      preset: 'native-ui',
      bundler: 'vite-react-native',
      settings: { viewport: { width: 393, height: 852 } },
      provenance: { presets: ['native-ui'] },
    },
  ],
  components: [
    {
      title: 'Components/Button',
      storyPath: 'packages/ui/Button.stories.tsx',
      tags: ['style-system'],
      shared: true,
      exports: [{ exportName: 'Playground' }, { exportName: 'Disabled' }],
    },
    {
      title: 'Dashboard/StatusBadge',
      storyPath: 'apps/dashboard/src/StatusBadge.stories.tsx',
      projectPath: 'apps/dashboard',
      tags: ['dashboard'],
      shared: false,
      exports: [{ exportName: 'Playground' }],
    },
  ],
  workspace: {
    configPath: 'style-system.config.yaml',
    settings: { root: true },
    sharedComponentTags: ['style-system'],
  },
  diagnostics: [],
  truncated: false,
};

const examples = [
  ['Session inventory', 'Sessions', 'Web · Native', 0],
  ['Switch teams', 'Account', 'Web', 1],
  ['Shared access', 'Design', 'Native', 3],
  ['Session ended', 'Sessions', 'Web · Native', 2],
  ['Workspace settings', 'Account', 'Web', -1],
  ['Invite members', 'Account', 'Web · Native', -2],
  ['Session details', 'Sessions', 'Native', -2],
] as const;

function PickerTarget({
  dark = false,
  loading = false,
  initial = '',
}: {
  dark?: boolean;
  loading?: boolean;
  initial?: string;
}) {
  const [query, search] = useState(initial);
  const [scope, select] = useState('');
  const [open, setOpen] = useState(false);
  const rows = examples.filter(
    ([name, group]) =>
      (!scope || scope === group) &&
      query
        .toLowerCase()
        .trim()
        .split(/\s+/)
        .every((term) => (name + ' ' + group).toLowerCase().includes(term)),
  );
  return (
    <main className="mx-auto flex h-screen w-full max-w-[620px] flex-col bg-po-bg font-sans text-sm text-po-text">
      <style>{themeCssText(builtinTheme(dark ? 'po-nord-dark' : 'po-one-light')!)}</style>
      <ComponentPicker
        scopes={['Account', 'Design', 'Sessions'].map((id) => ({
          id,
          label: id,
          count: examples.filter((row) => row[1] === id).length,
        }))}
        scope={scope}
        query={query}
        search={search}
        select={select}
        total={examples.length}
        diagnosticsOpen={open}
        toggleDiagnostics={() => setOpen(!open)}
        rescan={() => {}}
        choose={() => {}}
        clear={() => {
          select('');
          search('');
        }}
        rows={rows.map(([name, group, platform, index]) => ({
          id: name,
          name,
          group,
          platform,
          thumbnail: (
            <PickerImage
              loading={loading || index === -2}
              src={index >= 0 ? RENDER_IMAGES.at(index)?.src : undefined}
            />
          ),
        }))}
      />
    </main>
  );
}
export const Playground = { render: () => <PickerTarget /> };
export const Dark = { render: () => <PickerTarget dark /> };
export const Loading = { render: () => <PickerTarget loading /> };
export const EmptySearch = { render: () => <PickerTarget initial="Calendar" /> };
export const Empty = {
  render: () => (
    <div className="flex h-screen w-screen bg-po-bg">
      <StyleSystemBrowser
        {...slotPropsFixture({ sessionId: 'style-system-empty' }).props}
        initialCatalog={{ projects: [], components: [], diagnostics: [], truncated: false }}
      />
    </div>
  ),
};
export const PartialError = {
  render: () => (
    <div className="flex h-screen w-screen bg-po-bg">
      <StyleSystemBrowser
        {...slotPropsFixture({ sessionId: 'style-system-error' }).props}
        initialCatalog={{
          ...catalog,
          diagnostics: [{ path: 'apps/broken/style-system.config.yaml', message: 'Unknown preset: missing' }],
        }}
      />
    </div>
  ),
};
export const DiscoveryFailed = {
  render: () => (
    <div className="flex h-screen w-screen bg-po-bg">
      <StyleSystemBrowser {...slotPropsFixture({ sessionId: DISCOVERY_FAILED }).props} />
    </div>
  ),
};
