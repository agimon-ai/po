import { Panel, PanelHeader, PoNativeProvider } from '@agimon-ai/po-native-components';
import { type ReactNode, useState } from 'react';
import { ScrollView, useWindowDimensions, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import type {} from '../../../types/unistyles.native';
import { NewProfileForm } from './NewProfileForm.native';
import type { NewProfileDraft } from './profileCreateTypes';
import { ProfileTile, ProfilesView } from './ProfilesView.native';
import { inbox, personalDefault, rhea, workspaceDefault, workspaceProfiles, writer } from './profileView.fixtures';
import type { ProfileOverview } from './profileViewTypes';

const meta = { title: 'Native/Profile/Profiles', component: ProfilesView, tags: ['style-system', 'mockup', 'native'] };
export default meta;

function Frame({ children, scheme = 'light' }: { children: ReactNode; scheme?: 'light' | 'dark' }) {
  const { height, width } = useWindowDimensions();
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <ScrollView style={{ height, width }} contentContainerStyle={styles.screen}>
        {children}
      </ScrollView>
    </PoNativeProvider>
  );
}

function Catalog({
  workspace = false,
  initial,
  dark = false,
  embedded = false,
  detailState,
}: {
  workspace?: boolean;
  initial?: ProfileOverview;
  dark?: boolean;
  embedded?: boolean;
  detailState?: 'loading' | 'failed';
}) {
  const profiles: readonly ProfileOverview[] = workspace ? workspaceProfiles : [rhea];
  const [selectedName, setSelectedName] = useState(initial?.name);
  const defaultProfile = workspace ? workspaceDefault : personalDefault;
  const selected = detailState ? undefined : profiles.find((profile) => profile.name === selectedName);
  const noop = () => undefined;
  const editActions =
    !workspace && selected && !selected.readOnlyReason ? { identity: noop, persona: noop, settings: noop } : undefined;
  return (
    <Frame scheme={dark ? 'dark' : 'light'}>
      <ProfilesView
        scope={workspace ? 'Agiflow workspace' : 'On this computer'}
        profiles={profiles}
        defaultProfile={defaultProfile}
        selected={selected}
        detailState={detailState}
        onRetryDetail={detailState === 'failed' ? noop : undefined}
        onSelect={setSelectedName}
        onBack={() => setSelectedName(undefined)}
        onCreate={!workspace ? noop : undefined}
        onEditDefault={!workspace ? noop : undefined}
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
      <Panel>
        <PanelHeader style={styles.tileHeader}>{workspace ? 'Profiles' : 'Your agents'}</PanelHeader>
        <View style={styles.tileBody}>
          <ProfileTile
            profiles={workspace ? [writer, inbox] : [rhea]}
            defaultProfile={workspace ? workspaceDefault : personalDefault}
            onOpen={() => setOpen(true)}
          />
        </View>
      </Panel>
    </Frame>
  );
}

const styles = StyleSheet.create((theme) => ({
  screen: { flexGrow: 1, padding: theme.spacing(4), backgroundColor: theme.colors.bg },
  tileHeader: {
    paddingHorizontal: theme.spacing(4),
    paddingVertical: theme.spacing(2.5),
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: theme.colors['border-soft'],
  },
  tileBody: { padding: theme.spacing(4) },
}));

export const Playground = { render: () => <Catalog /> };
export const SettingsEmbedded = { render: () => <Catalog embedded /> };
export const Home = { render: () => <TileFlow /> };
export const Workspace = { render: () => <TileFlow workspace /> };
export const PersonalDetail = { render: () => <Catalog initial={rhea} /> };
export const RepositoryDetail = { render: () => <Catalog workspace initial={writer} /> };
export const PluginDetail = { render: () => <Catalog workspace initial={inbox} /> };
export const DetailFailed = { render: () => <Catalog detailState="failed" /> };
export const Dark = { render: () => <Catalog initial={rhea} dark /> };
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
export const Unavailable = {
  render: () => (
    <Frame>
      <ProfilesView
        scope="Agiflow workspace"
        profiles={[rhea, writer]}
        unavailable
        onSelect={() => undefined}
        onBack={() => undefined}
        onRetry={() => undefined}
      />
    </Frame>
  ),
};

function CreatePreview() {
  const [value, setValue] = useState<NewProfileDraft>({ alias: 'rhea', displayName: 'Rhea', preset: 'focused' });
  const [pending, setPending] = useState(false);
  return (
    <Frame>
      <NewProfileForm
        value={value}
        pending={pending}
        onChange={setValue}
        onCancel={() => setValue({ alias: '', displayName: '', preset: 'focused' })}
        onCreate={() => setPending(true)}
      />
    </Frame>
  );
}

export const CreateProfile = { render: () => <CreatePreview /> };
