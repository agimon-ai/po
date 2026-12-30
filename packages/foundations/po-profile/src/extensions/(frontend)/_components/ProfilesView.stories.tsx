import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import { Panel, PanelHeader } from '@agimon-ai/po-web-components';
import { type CSSProperties, type ReactNode, useState } from 'react';

import { NewProfileForm } from './NewProfileForm';
import type { NewProfileDraft } from './profileCreateTypes';
import { ProfileTile, ProfilesView } from './ProfilesView';
import { inbox, personalDefault, rhea, workspaceDefault, workspaceProfiles, writer } from './profileView.fixtures';
import type { ProfileOverview } from './profileViewTypes';

const meta = { title: 'Web/Profile/Profiles', component: ProfilesView, tags: ['style-system', 'mockup'] };
export default meta;

function Frame({ children, dark = false, narrow = false }: { children: ReactNode; dark?: boolean; narrow?: boolean }) {
  const theme = builtinTheme(dark ? 'po-nord-dark' : 'po-one-light');
  return (
    <div
      style={
        theme ? ({ ...themeCssVariables(theme), colorScheme: dark ? 'dark' : 'light' } as CSSProperties) : undefined
      }
      className="min-h-screen w-screen bg-po-bg px-4 py-6"
    >
      <div className="mx-auto max-w-4xl data-narrow:max-w-sm" data-narrow={narrow ? '' : undefined}>
        {children}
      </div>
    </div>
  );
}

function Catalog({
  workspace = false,
  initial,
  unavailable = false,
  dark = false,
  narrow = false,
  embedded = false,
  detailState,
}: {
  workspace?: boolean;
  initial?: ProfileOverview;
  unavailable?: boolean;
  dark?: boolean;
  narrow?: boolean;
  embedded?: boolean;
  detailState?: 'loading' | 'failed';
}) {
  const [selectedName, setSelectedName] = useState(initial?.name);
  const profiles: readonly ProfileOverview[] = workspace ? workspaceProfiles : [rhea];
  const defaultProfile = unavailable ? undefined : workspace ? workspaceDefault : personalDefault;
  const selected = detailState ? undefined : profiles.find((profile) => profile.name === selectedName);
  const noop = () => undefined;
  const editActions =
    !workspace && selected && !selected.readOnlyReason ? { identity: noop, persona: noop, settings: noop } : undefined;
  return (
    <Frame dark={dark} narrow={narrow}>
      <ProfilesView
        scope={workspace ? 'Agiflow workspace' : 'On this computer'}
        profiles={unavailable ? profiles.filter((profile) => profile.name !== inbox.name) : profiles}
        unavailable={unavailable}
        defaultProfile={defaultProfile}
        selected={selected}
        detailState={detailState}
        onRetryDetail={detailState === 'failed' ? noop : undefined}
        onSelect={setSelectedName}
        onBack={() => setSelectedName(undefined)}
        onRetry={unavailable ? noop : undefined}
        onCreate={!workspace && !unavailable ? noop : undefined}
        onEditDefault={!workspace && defaultProfile ? noop : undefined}
        editActions={editActions}
        hideTitle={embedded}
      />
    </Frame>
  );
}

function TileFlow({ workspace = false }: { workspace?: boolean }) {
  const [open, setOpen] = useState(false);
  if (open) return <Catalog workspace={workspace} />;
  return (
    <Frame>
      <h1 className="mb-4 text-2xl font-semibold text-po-hi">{workspace ? 'Agiflow' : 'Home'}</h1>
      <Panel className="max-w-md">
        <PanelHeader className="border-b border-po-border-soft px-4 py-2.5 text-base font-semibold text-po-hi">
          {workspace ? 'Profiles' : 'Your agents'}
        </PanelHeader>
        <div className="p-4">
          <ProfileTile
            profiles={workspace ? [writer, inbox] : [rhea]}
            defaultProfile={workspace ? workspaceDefault : personalDefault}
            onOpen={() => setOpen(true)}
          />
        </div>
      </Panel>
    </Frame>
  );
}

export const Playground = { render: () => <Catalog /> };
export const SettingsEmbedded = { render: () => <Catalog embedded initial={rhea} /> };
export const Home = { render: () => <TileFlow /> };
export const Workspace = { render: () => <TileFlow workspace /> };
export const PersonalDetail = { render: () => <Catalog initial={rhea} /> };
export const RepositoryDetail = { render: () => <Catalog workspace initial={writer} /> };
export const PluginDetail = { render: () => <Catalog workspace initial={inbox} /> };
export const DetailFailed = { render: () => <Catalog detailState="failed" /> };
export const Unavailable = { render: () => <Catalog workspace unavailable /> };
export const Dark = { render: () => <Catalog initial={rhea} dark /> };
export const Narrow = { render: () => <Catalog initial={rhea} narrow /> };
export const Loading = {
  render: () => (
    <Frame>
      <ProfilesView scope="On this computer" onSelect={() => undefined} onBack={() => undefined} />
    </Frame>
  ),
};
export const Empty = {
  render: () => (
    <Frame>
      <ProfilesView scope="On this computer" profiles={[]} onSelect={() => undefined} onBack={() => undefined} />
    </Frame>
  ),
};

function CreatePreview() {
  const [value, setValue] = useState<NewProfileDraft>({ alias: 'rhea', displayName: 'Rhea', preset: 'focused' });
  const [pending, setPending] = useState(false);
  return (
    <Frame>
      <div className="mx-auto max-w-xl">
        <NewProfileForm
          value={value}
          pending={pending}
          onChange={setValue}
          onCancel={() => setValue({ alias: '', displayName: '', preset: 'focused' })}
          onCreate={() => setPending(true)}
        />
      </div>
    </Frame>
  );
}

export const CreateProfile = { render: () => <CreatePreview /> };
