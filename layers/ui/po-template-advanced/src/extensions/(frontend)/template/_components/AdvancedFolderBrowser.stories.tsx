import type { WebTemplateRailActions } from '@agimon-ai/po-core/web';
import { templateRailStub } from '@agimon-ai/po-web-dashboard/testing';
import { storyTheme } from '@agimon-ai/po-web-dashboard/testing';

import { AdvancedFolderBrowser } from './AdvancedFolderBrowser';

const noop = (): void => undefined;
const listDirectory = templateRailStub().rail.actions.listDirectory;
const failing: WebTemplateRailActions['listDirectory'] = () => Promise.resolve({ error: 'Permission denied' });

function Browser({
  list = listDirectory,
  scheme = 'light',
}: {
  list?: WebTemplateRailActions['listDirectory'];
  scheme?: 'light' | 'dark';
}) {
  return (
    <div style={storyTheme(scheme)} className="w-[420px] bg-po-panel p-4 font-sans text-po-text">
      <AdvancedFolderBrowser start="/Users/dev" listDirectory={list} onSelect={noop} />
    </div>
  );
}

const meta = { title: 'Templates/Advanced/Folder browser', component: AdvancedFolderBrowser, tags: ['style-system'] };
export default meta;

export const Playground = { render: () => <Browser /> };

export const Dark = { render: () => <Browser scheme="dark" /> };

/** The server could not list the folder. */
export const ListError = { render: () => <Browser list={failing} /> };
