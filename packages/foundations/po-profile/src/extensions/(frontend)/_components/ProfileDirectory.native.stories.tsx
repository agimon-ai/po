import { PoNativeProvider } from '@agimon-ai/po-native-components';
import { useWindowDimensions, View } from 'react-native';
import { UnistylesRuntime } from 'react-native-unistyles';

import {
  type DirectoryComputer,
  type DirectoryProfile,
  ProfileDirectory,
  type ProfileDirectoryProps,
} from './ProfileDirectory.native';

type StoryComputer = DirectoryComputer & { profiles: readonly DirectoryProfile[] };

const COMPUTERS: readonly StoryComputer[] = [
  {
    id: 'dev',
    label: 'Dev',
    profiles: [
      { name: 'po', displayName: 'Po', source: 'Personal', isDefault: true },
      { name: 'mira', displayName: 'Mira (Sales)', source: 'Personal' },
      { name: 'moth', displayName: 'Moth (Personal)', source: 'Personal' },
      { name: 'pip', displayName: 'Pip (Marketing)', source: 'Personal' },
      { name: 'tuck', displayName: 'Tuck (Dev)', role: 'Builds and reviews code', source: 'Personal' },
    ],
  },
  {
    id: 'staging',
    label: 'Staging',
    profiles: [
      { name: 'po', displayName: 'Po', source: 'Personal', isDefault: true },
      { name: 'fiona', displayName: 'Fiona Campbell', source: 'Personal' },
    ],
  },
];

const MANY: readonly StoryComputer[] = COMPUTERS.map((computer) => ({
  ...computer,
  profiles: [
    ...computer.profiles,
    ...Array.from({ length: 120 }, (_, index) => ({
      name: `helper-${index + 1}`,
      displayName: `Helper ${index + 1}`,
      source: 'Personal',
    })),
  ],
}));

const LONG: readonly StoryComputer[] = [
  {
    id: 'studio',
    label: 'studio-macbook-pro.local',
    profiles: [
      {
        name: 'long',
        displayName: 'Customer research and competitive analysis assistant',
        role: 'Reads interviews, compares notes and writes a weekly summary for the whole team',
        source: 'This repository',
        isDefault: true,
      },
    ],
  },
  ...COMPUTERS,
];

const EIGHT: readonly StoryComputer[] = [
  ...COMPUTERS,
  ...['Travel laptop', 'Home server', 'studio-macbook-pro.local', 'Build machine', 'Office iMac', 'Lab'].map(
    (label, index) => ({
      id: `computer-${index}`,
      label,
      profiles: [{ name: 'po', displayName: 'Po', source: 'Personal', isDefault: true }],
    }),
  ),
];

const noop = () => undefined;

function Directory({
  dark = false,
  computers = COMPUTERS,
  ...props
}: Partial<ProfileDirectoryProps> & { dark?: boolean }) {
  const { height, width } = useWindowDimensions();
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(dark ? 'dark' : 'light');
  return (
    <PoNativeProvider>
      <View style={{ height, width }}>
        <ProfileDirectory computers={computers} onOpen={noop} onManage={noop} onRetry={noop} {...props} />
      </View>
    </PoNativeProvider>
  );
}

const meta = {
  title: 'Native/Profile/Directory',
  component: Directory,
  tags: ['style-system', 'native'],
};
export default meta;

export const Playground = { render: () => <Directory /> };
export const Dark = { render: () => <Directory dark /> };
export const EightComputers = { render: () => <Directory dark computers={EIGHT} /> };
export const EightComputersPicker = { render: () => <Directory dark computers={EIGHT} pickerOpen /> };
export const EightComputersFiltered = {
  render: () => <Directory dark computers={EIGHT} initialComputer="staging" />,
};
export const Searching = { render: () => <Directory dark initialQuery="po" /> };
export const NoMatch = { render: () => <Directory dark initialQuery="zebra" /> };
export const ManyProfiles = { render: () => <Directory dark computers={MANY} /> };
export const LongNames = { render: () => <Directory dark computers={LONG} /> };
export const Loading = {
  render: () => <Directory dark computers={COMPUTERS.map(({ id, label }) => ({ id, label }))} />,
};
export const ComputerUnavailable = {
  render: () => <Directory dark computers={[...COMPUTERS, { id: 'travel', label: 'Travel', unavailable: true }]} />,
};
export const Empty = {
  render: () => <Directory dark computers={COMPUTERS.map((computer) => ({ ...computer, profiles: [] }))} />,
};
