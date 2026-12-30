import {
  fileTree,
  filterFiles,
  sortFiles,
  type FileItem,
  type FileKind,
  type FileLayout,
  type FileModified,
  type FileSort,
  type FileSortDirection,
} from '@agimon-ai/po-web-components/text';
import { useState } from 'react';
import { Image, Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { FileList } from './FileList';
import { PoNativeProvider } from './PoNativeProvider';

const NOW = Date.UTC(2026, 4, 15, 12);
const items: FileItem[] = [
  { path: 'brief.md', name: 'brief.md', size: 2400, modifiedAt: NOW - 3600000 },
  { path: 'reports/summary.md', name: 'summary.md', size: 5800, modifiedAt: NOW - 86400000 },
  { path: 'notes/summary.md', name: 'summary.md', size: 1300, modifiedAt: NOW - 172800000 },
  { path: 'images/proposal.png', name: 'proposal.png', size: 34800, modifiedAt: NOW - 259200000 },
];
const longItems: FileItem[] = Array.from({ length: 120 }, (_, index) => ({
  path: `renders/screenshot-${String(index + 1).padStart(3, '0')}.png`,
  name: `screenshot-${String(index + 1).padStart(3, '0')}.png`,
  size: 34800,
  modifiedAt: NOW,
}));
const meta = {
  title: 'Native/Artifacts',
  component: FileList,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;

function BrowserStory({
  layout: initialLayout = 'list',
  selected = false,
  filtered = false,
  loading = false,
  error,
  empty = false,
  scheme = 'dark',
  long = false,
}: {
  layout?: FileLayout;
  selected?: boolean;
  filtered?: boolean;
  loading?: boolean;
  error?: string;
  empty?: boolean;
  scheme?: 'light' | 'dark';
  long?: boolean;
}) {
  // The native preview preset pins dark; review both registered native themes locally.
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  const [layout, setLayout] = useState(initialLayout);
  const [query, setQuery] = useState(filtered ? 'summary' : '');
  const [type, setType] = useState<FileKind | 'any'>(filtered ? 'Markdown' : 'any');
  const [modified, setModified] = useState<FileModified>(filtered ? '7days' : 'any');
  const [sort, setSort] = useState<FileSort>('name');
  const [direction, setDirection] = useState<FileSortDirection>('asc');
  const inventory = empty ? [] : long ? longItems : items;
  const [selection, setSelection] = useState<FileItem | undefined>(selected ? inventory[1] : undefined);
  const [closed, setClosed] = useState<string[]>([]);
  const [opened, setOpened] = useState('');
  const visible = sortFiles(filterFiles(inventory, { query, type, modified }, NOW), sort, direction);
  return (
    <PoNativeProvider style={styles.frame}>
      <View style={[styles.screen, styles.content]}>
        <FileList
          label="artifacts"
          emptyText="Documents saved for this session will appear here."
          items={visible}
          onOpen={setOpened}
          loading={loading}
          error={error}
          browser={{
            layout,
            onLayoutChange: setLayout,
            query,
            onQueryChange: setQuery,
            type,
            onTypeChange: setType,
            modified,
            onModifiedChange: setModified,
            sort,
            onSortChange: setSort,
            direction,
            onDirectionChange: setDirection,
            rows: fileTree(visible, (path) => !closed.includes(path)),
            onToggleDirectory: (path) =>
              setClosed((paths) => (paths.includes(path) ? paths.filter((value) => value !== path) : [...paths, path])),
            selected: selection,
            onSelect: setSelection,
            onCloseSelection: () => setSelection(undefined),
            totalCount: inventory.length,
            renderImage: () => (
              <Image accessibilityLabel="Proposal fixture" source={{ uri: FIXTURE_IMAGE }} style={styles.image} />
            ),
          }}
        />
        {opened ? <Text style={styles.meta}>Opened {opened}</Text> : null}
      </View>
    </PoNativeProvider>
  );
}

// Embedded image fixture, no network or session asset access.
const FIXTURE_IMAGE =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAPAAAACgCAIAAAC9uXYyAAADWUlEQVR4nO3SsQ0DMAwDwSyeibNEetUEJNB3E5jWf35Q5LP9AEgSNFUETRVBU0XQVBE0VQRNFUFTRdBUETRVBE0VQVNF0FQRNFUETRVBU0XQVBE0VQRNFUFTRdBUETRVBE0VQT/qe0xql6AftR3wlNol6EdtBzyldgn6UdsBT6ldgn7UdsBTapegH7Ud8JTaJehHbQc8pXYJ+lHbAU+pXYJ+1HbAU2qXoB+1HfCU2iXoR20HPKV2CfpR2wFPqV2CftR2wFNql6AftR3wlNol6EdtBzyldgn6UdsBT6ldsaC3P2RK7Wq1fZ8ptUvQj9q+z5TaJehHbd9nSu0S9KO27zOldgn6Udv3mVK7BP2o7ftMqV2CftT2fabULkE/avs+U2qXoB+1fZ8ptUvQj9q+z5TaJehHbd9nSu0S9KO27zOldgn6Udv3mVK7BP2o7ftMqV2CftT2fabULkE/avs+U2qXoB+1fZ8ptUvQj9q+z5TaJehHbd9nSu0S9KO27zOldgn6Udv3mVK7BP2o7ftMqV2CftT2fabULkE/avs+U2qXoO06IbVL0HadkNolaLtOSO0StF0npHYJ2q4TUrsEbdcJqV2CtuuE1C5B23VCapeg7TohtUvQdp2Q2iVou05I7RK0XSekdgnarhNSuwRt1wmpXYK264TULkHbdUJql6DtOiG1S9B2nZDaJWi7TkjtErRdJ6R2CdquE1K7BG3XCaldgrbrhNQuQdt1QmqXoO06IbVL0HadkNolaLtOSO0StF0npHYJ2q4TUrsEbdcJqV2CtuuE1C5B23VCapeg7TohtUvQdp2Q2iVou05I7RK0XSekdgnarhNSuwRt1wmpXYK264TULkHbdUJql6DtOiG1S9B2nZDaJWi7TkjtErRdJ6R2CdquE1K7BG3XCaldgrbrhNQuQdt1QmqXoO06IbVL0HadkNolaLtOSO0StF0npHYJ2q4TUrsEbdcJqV2CtuuE1C5B23VCalcsaLhA0FQRNFUETRVBU0XQVBE0VQRNFUFTRdBUETRVBE0VQVNF0FQRNFUETRVBU0XQVBE0VQRNFUFTRdBUETRVBE0VQVNF0FQRNFUETRVBU0XQVBE0VQRNFUFTRdBUETRVBE0VQVNF0FQRNFUETZU/O3oX7I8E/7QAAAAASUVORK5CYII=';

export const Playground = { render: () => <BrowserStory /> };
export const Tree = { render: () => <BrowserStory layout="tree" /> };
export const Grid = { render: () => <BrowserStory layout="grid" /> };
export const Selected = { render: () => <BrowserStory selected /> };
export const LightTree = { render: () => <BrowserStory layout="tree" scheme="light" /> };
export const LightGrid = { render: () => <BrowserStory layout="grid" scheme="light" /> };
export const LightSelected = { render: () => <BrowserStory selected scheme="light" /> };
export const LongGridSelected = { render: () => <BrowserStory layout="grid" selected long /> };
export const LightLongGridSelected = { render: () => <BrowserStory layout="grid" selected long scheme="light" /> };
export const Filtered = { render: () => <BrowserStory filtered /> };
export const Recent = {
  render: () => (
    <PoNativeProvider style={styles.frame}>
      <View style={[styles.rail, styles.content]}>
        <FileList
          label="artifacts"
          emptyText="Documents saved for this session will appear here."
          items={items.slice(0, 3)}
          onOpen={() => {}}
        />
      </View>
    </PoNativeProvider>
  ),
};
export const Empty = { render: () => <BrowserStory empty /> };
export const Loading = { render: () => <BrowserStory loading /> };
export const Error = { render: () => <BrowserStory error="The artifact folder could not be read." /> };

const styles = StyleSheet.create((theme) => ({
  frame: { flex: 0, height: 852 },
  image: { width: '100%', height: '100%' },
  meta: { color: theme.colors.dim, fontSize: theme.fontSize.sm },
  screen: { height: 852, backgroundColor: theme.colors.bg },
  rail: { height: 852, backgroundColor: theme.colors.rail },
  content: { padding: theme.spacing(4), gap: theme.spacing(3) },
}));
