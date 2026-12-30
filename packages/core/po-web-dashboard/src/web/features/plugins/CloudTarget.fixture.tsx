// Design targets only. All actions are local previews, with no archive parsing or persistence.
// no-untranslated-jsx: ignore - deterministic English design copy, not production UI.
import { Button, SettingsNote } from '@agimon-ai/po-web-components';
import { type ReactNode, useState } from 'react';

import type { PluginScope } from '../../../types/plugins';
import { OrgLibraryView, type OrgLibraryReview, type OrgLibraryViewProps } from './OrgLibraryView';
import { themeStyle, useDocumentTheme } from './plugins.fixture';
import { SpaceChooser } from './SpaceChooser';

type Tab = 'org' | 'mine' | 'personal';
type Review = OrgLibraryReview;
export type Variant = {
  role?: 'owner' | 'admin' | 'member';
  tab?: Tab;
  state?: OrgLibraryViewProps['state'];
  review?: Review;
  dark?: boolean;
  environment?: 'cloud' | 'desktop';
  embedded?: boolean;
  scopeSwitch?: ReactNode;
  storefront?: boolean;
};

const RELEASES = [
  {
    id: 'field-notes',
    name: 'Field notes',
    version: '0.3.0',
    format: 'Agent plugin ZIP',
    file: 'field-notes-0.3.0.zip',
    description: 'Skills for collecting research notes and recording sources.',
    publisher: 'Maya Chen',
    published: '12 June 2026',
    enabled: false,
    desktop: false,
  },
  {
    id: 'team-feedback',
    name: 'Team feedback',
    version: '1.2.0',
    format: 'Po plugin tgz',
    file: 'team-feedback-1.2.0.tgz',
    description: 'Ask for feedback within a session.',
    publisher: 'Alex Rivera',
    published: '10 June 2026',
    enabled: true,
    desktop: false,
  },
  {
    id: 'local-tools',
    name: 'Local tools',
    version: '0.5.0',
    format: 'Po plugin tgz',
    file: 'local-tools-0.5.0.tgz',
    description: 'Connect Po to tools installed on your computer.',
    publisher: 'Maya Chen',
    published: '9 June 2026',
    enabled: false,
    desktop: true,
  },
] as const;

export function Preview({
  role = 'owner',
  tab: initialTab = 'org',
  state = 'ready',
  review: initialReview = null,
  dark,
  environment = 'cloud',
  embedded = false,
  scopeSwitch,
  storefront,
}: Variant) {
  const [tab, setTab] = useState<Tab>(initialTab);
  const desktop = environment === 'desktop';
  const canManage = tab === 'personal' || desktop || role !== 'member';
  const [review, setReview] = useState<Review>(canManage ? initialReview : null);
  const [selected, setSelected] = useState<(typeof RELEASES)[number]>(RELEASES[0]);
  const [query, setQuery] = useState('');
  const [notice, setNotice] = useState('');
  const close = () => setReview(null);
  const finishPreview = () => {
    setNotice('Design preview only. No plugins or organization settings were changed.');
    close();
  };
  const archive =
    review === 'tgz' ? { ...RELEASES[1], version: '1.3.0', file: 'team-feedback-1.3.0.tgz' } : RELEASES[0];
  const items = RELEASES.map((plugin) => ({
    ...plugin,
    description: storefront
      ? ['Collect research notes', 'Ask for feedback', 'Local files'][RELEASES.indexOf(plugin)]
      : plugin.description,
    reason: 'Requires local processes unavailable in cloud sessions.',
    capabilities:
      plugin.id === 'field-notes'
        ? 'Adds 2 research skills. No MCP servers declared in this sample.'
        : 'Requires local processes on this computer.',
    ...(!desktop && plugin.id === 'team-feedback'
      ? { runtimeNote: 'Cloud full runtime: an isolated screen is expected for this release.' }
      : {}),
    ...(plugin.enabled
      ? {
          update: {
            ...plugin,
            version: '1.3.0',
            capabilities: 'Team feedback asks for feedback in sessions. This sample update adds no new permissions.',
          },
          updateNote: desktop
            ? 'Version 1.3.0 available. This computer stays on 1.2.0 until you update here.'
            : 'Version 1.3.0 available. Acme cloud stays on 1.2.0 until an owner or admin updates cloud.',
        }
      : {}),
  }));
  const selectedItem =
    review === 'update' || review === 'remove' ? items[1]! : items.find((item) => item.id === selected.id)!;
  return (
    <OrgLibraryView
      role={role}
      orgName="Acme"
      environment={environment}
      embedded={embedded}
      scopeSwitch={scopeSwitch}
      libraryActions={storefront && canManage}
      tab={tab}
      onTabChange={setTab}
      state={state}
      releases={items}
      review={review}
      selected={selectedItem}
      archive={{
        ...archive,
        capabilities:
          review === 'zip'
            ? 'Contains 2 skills. No MCP servers declared in this sample.'
            : 'Contains server code and a web screen. Only share code your organization trusts.',
      }}
      query={query}
      onQueryChange={setQuery}
      notice={notice}
      dialogStyle={themeStyle(dark ? 'dark' : 'light')}
      onReview={(next, item) => {
        if (item) setSelected(RELEASES.find((release) => release.id === item.id)!);
        setReview(next);
      }}
      closeLabel="Close preview"
      onClose={close}
      onConfirm={finishPreview}
      onRetry={() => setNotice('Design preview only. Retry would request the library again.')}
      onProvenance={(plugin) =>
        setNotice(`${plugin.file} · Uploaded by ${plugin.publisher} to Acme. Design fixture, not a verified release.`)
      }
      uploadContent={
        <>
          <p className="text-base">Owners and admins can share an agent plugin ZIP or a Po plugin tgz with Acme.</p>
          <SettingsNote>Design preview: choose a fixed sample below. No file is read or uploaded.</SettingsNote>
          <Button variant="outline" onClick={() => setReview('zip')}>
            Preview agent plugin ZIP
          </Button>
          <Button variant="outline" onClick={() => setReview('tgz')}>
            Preview Po plugin tgz
          </Button>
        </>
      }
    />
  );
}

export function CloudTarget({
  screen,
  scheme,
  scopeSwitch,
}: {
  screen: string;
  scheme: 'light' | 'dark';
  scopeSwitch: ReactNode;
}) {
  return (
    <div style={themeStyle(scheme)} className="relative min-h-screen w-screen bg-po-bg text-base text-po-hi">
      <Preview
        embedded
        storefront
        role={screen === 'Admin' ? 'admin' : 'member'}
        scopeSwitch={scopeSwitch}
        dark={scheme === 'dark'}
      />
    </div>
  );
}

export function SpaceTarget({ screen, scheme = 'dark' }: { screen: string; scheme?: 'dark' | 'light' }) {
  useDocumentTheme(scheme);
  const user: PluginScope = { kind: 'host', host: 'This computer', label: 'This computer' };
  const workspace: PluginScope = {
    kind: 'workspace',
    host: user.host,
    label: screen === 'LongLabels' ? 'Nhóm nghiên cứu sản phẩm' : 'sample-site',
  };
  const [scope, setScope] = useState<PluginScope>(screen === 'User' ? user : workspace);
  const [library, setLibrary] = useState(['Cloud', 'Admin'].includes(screen));
  return (
    <SpaceChooser
      defaultOpen={screen === 'Spaces'}
      scope={scope}
      scopes={[user, workspace]}
      onScopeChange={(next) => {
        setScope(next);
        setLibrary(false);
      }}
      organizationName={screen === 'SignedOut' || screen === 'Offline' ? undefined : 'Acme'}
      onLibrary={() => setLibrary(true)}
      library={library}
    />
  );
}
