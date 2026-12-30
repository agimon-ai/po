import { PoNativeProvider } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useState } from 'react';
import { View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import type {} from '../../../types/unistyles.native';
import type { SpacePageDraftEntry } from '../_lib/spacePageDraft';
import {
  SpaceHomeCardView,
  SpaceHostEditSheet,
  SpaceHostPageReaderView,
  SpaceHostPageView,
  SpaceHostPreviewView,
  SpaceHostTrashView,
  type SpaceComputer,
} from './SpaceHost.native';

const items = [
  { path: 'reports/brief.md', name: 'brief.md', size: 2400, modifiedAt: 300 },
  { path: 'notes.md', name: 'notes.md', size: 1200, modifiedAt: 200 },
  { path: 'budget.csv', name: 'budget.csv', size: 800, modifiedAt: 100 },
];
// A second paired computer with its own files, for the combined Home card.
const studioItems = [
  { path: 'designs/home.png', name: 'home.png', size: 52000, modifiedAt: 250 },
  { path: 'invoice.pdf', name: 'invoice.pdf', size: 9100, modifiedAt: 50 },
];
const PERSONAL = [{ id: 'personal', label: 'Personal' }];
const meta = {
  title: 'Native/Space',
  component: SpaceHostPageView,
  tags: ['style-system', 'native'],
};
export default meta;

type State = 'populated' | 'empty' | 'loading' | 'error' | 'denied' | 'combined' | 'partial' | 'single' | 'twins';

const local = (listing?: SpaceComputer['listing']): SpaceComputer => ({
  hostId: 'local',
  current: true,
  label: 'This computer',
  listing,
});

function computersFor(state: State, listing?: SpaceComputer['listing']): SpaceComputer[] {
  const mac = { hostId: 'mac', current: true, label: 'MacBook Pro' };
  if (state === 'combined')
    return [
      { ...mac, listing: { items } },
      { hostId: 'studio', current: false, label: 'Studio', listing: { items: studioItems } },
    ];
  if (state === 'partial')
    return [
      { ...mac, listing: { items } },
      { hostId: 'studio', current: false, label: 'Studio', offline: true },
    ];
  // Two computers named alike holding the same path: only the phone's current one opens it.
  if (state === 'twins')
    return [
      { hostId: 'mac-b', current: false, label: 'MacBook Pro', listing: { items: [items[0]!] } },
      { ...mac, listing: { items: [{ ...items[0]!, modifiedAt: 290 }] } },
    ];
  if (state === 'single') return [local({ items: [items[0]!] })];
  return [local(listing)];
}

function Story({
  state = 'populated',
  card = false,
  scheme = 'dark',
  spaces = PERSONAL,
}: {
  state?: State;
  card?: boolean;
  scheme?: 'light' | 'dark';
  spaces?: readonly { id: string; label: string }[];
}) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  const [space, setSpace] = useState('personal');
  const listing =
    state === 'loading'
      ? undefined
      : state === 'denied'
        ? { items: [], denied: true }
        : {
            items: state === 'empty' ? [] : items,
            error: state === 'error' ? 'Space could not be loaded.' : undefined,
          };
  return (
    <PoNativeProvider style={styles.frame}>
      <View style={styles.screen}>
        {card ? (
          <SpaceHomeCardView computers={computersFor(state, listing)} onOpen={() => undefined} />
        ) : (
          <SpaceHostPageView
            spaces={spaces}
            space={space}
            onSpaceChange={setSpace}
            listing={listing}
            onRetry={() => undefined}
            onOpen={() => undefined}
          />
        )}
      </View>
    </PoNativeProvider>
  );
}

function PreviewStory() {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme('dark');
  return (
    <PoNativeProvider style={styles.frame}>
      <SpaceHostPreviewView
        label="Personal"
        onBack={() => undefined}
        path="reports/brief.md"
        item={items[0]}
        scopeKey="space:personal"
        loadPreview={async () => ({
          path: 'reports/brief.md',
          content: '# Brief\n\nLaunch the spring range in two weeks.',
          mimeType: 'text/markdown',
        })}
        onOpenPath={() => undefined}
      />
    </PoNativeProvider>
  );
}

export const Playground = { render: () => <Story /> };
export const Light = { render: () => <Story scheme="light" /> };
export const SeveralSpaces = {
  render: () => <Story spaces={[...PERSONAL, { id: 'team', label: 'Team' }]} />,
};
export const Empty = { render: () => <Story state="empty" /> };
export const Loading = { render: () => <Story state="loading" /> };
export const Error = { render: () => <Story state="error" /> };
// A refusal shows only the denied state, never the names; closing an open file on refusal is covered in tests/native.
export const DeniedAfterLoad = { render: () => <Story state="denied" /> };
export const PreviewWithBack = { render: () => <PreviewStory /> };
export const HomeCard = { render: () => <Story card /> };
export const HomeSingleFile = { render: () => <Story card state="single" /> };
export const HomeSameLabel = { render: () => <Story card state="twins" /> };
export const HomeEmpty = { render: () => <Story card state="empty" /> };
export const HomeLoading = { render: () => <Story card state="loading" /> };
export const HomeError = { render: () => <Story card state="error" /> };
export const HomeDenied = { render: () => <Story card state="denied" /> };
export const HomeCombined = { render: () => <Story card state="combined" /> };
export const HomeCombinedLight = { render: () => <Story card state="combined" scheme="light" /> };
export const HomePartial = { render: () => <Story card state="partial" /> };

export const PostDeleteHostPageUndo = {
  render: () => {
    UnistylesRuntime.setAdaptiveThemes(false);
    UnistylesRuntime.setTheme('dark');
    return (
      <PoNativeProvider style={styles.frame}>
        <View style={styles.screen}>
          <SpaceHostPageView
            spaces={[...PERSONAL, { id: 'team', label: 'Team' }]}
            space="personal"
            onSpaceChange={() => undefined}
            hostLabel="MacBook Pro"
            pageHosts={[
              { id: 'host-mac', label: 'MacBook Pro' },
              { id: 'host-studio', label: 'Studio Mac' },
            ]}
            activeHostId="host-mac"
            onSwitchHost={() => undefined}
            listing={{ items }}
            trashCount={3}
            onOpenTrash={() => undefined}
            onCreateSpace={() => undefined}
            onRetry={() => undefined}
            onOpen={() => undefined}
            undoBanner={{
              hostId: 'host-mac',
              entry: {
                entryId: 'trash-space-1',
                kind: 'space',
                spaceId: 'product-specs',
                spaceLabel: 'Product Specs',
                name: 'Product Specs',
                deletedAt: Date.UTC(2026, 9, 22, 9),
                itemCount: 4,
                size: 18400,
              },
            }}
            onUndoDelete={() => undefined}
            onDismissUndo={() => undefined}
          />
        </View>
      </PoNativeProvider>
    );
  },
};

export const HandoffLaunchFailed = {
  render: () => {
    UnistylesRuntime.setAdaptiveThemes(false);
    UnistylesRuntime.setTheme('dark');
    return (
      <PoNativeProvider style={styles.frame}>
        <View style={styles.screen}>
          <SpaceHostPageView
            spaces={PERSONAL}
            space="personal"
            onSpaceChange={() => undefined}
            hostLabel="MacBook Pro"
            listing={{ items }}
            trashCount={1}
            onOpenTrash={() => undefined}
            onCreateSpace={() => undefined}
            onRetry={() => undefined}
            onOpen={() => undefined}
            handoffBanner={{
              kind: 'failed',
              message: 'Session was created but Author could not load this file.',
              sessionId: 'session-new-42',
            }}
            onOpenCreatedSession={() => undefined}
            onDismissHandoff={() => undefined}
          />
        </View>
      </PoNativeProvider>
    );
  },
};

export const HandoffPreviewOnly = {
  render: () => {
    UnistylesRuntime.setAdaptiveThemes(false);
    UnistylesRuntime.setTheme('dark');
    return (
      <PoNativeProvider style={styles.frame}>
        <View style={styles.screen}>
          <SpaceHostPageView
            spaces={PERSONAL}
            space="personal"
            onSpaceChange={() => undefined}
            hostLabel="MacBook Pro"
            listing={{ items }}
            trashCount={1}
            onOpenTrash={() => undefined}
            onCreateSpace={() => undefined}
            onRetry={() => undefined}
            onOpen={() => undefined}
            handoffBanner={{
              kind: 'preview-only',
              message: 'Opened as preview only because this file is read-only.',
              sessionId: 'session-42',
            }}
            onOpenCreatedSession={() => undefined}
            onDismissHandoff={() => undefined}
          />
        </View>
      </PoNativeProvider>
    );
  },
};

const TRASH_ENTRIES = [
  {
    entryId: 'trash-file-1',
    kind: 'file' as const,
    spaceId: 'personal',
    spaceLabel: 'Personal',
    originalPath: 'roadmap.md',
    name: 'roadmap.md',
    deletedAt: Date.UTC(2026, 9, 22, 9),
    itemCount: 1,
    size: 4200,
  },
  {
    entryId: 'trash-space-1',
    kind: 'space' as const,
    spaceId: 'product-specs',
    spaceLabel: 'Product Specs',
    name: 'Product Specs',
    deletedAt: Date.UTC(2026, 9, 22, 8, 50),
    itemCount: 4,
    size: 18400,
  },
];

export const RecentlyDeleted = {
  render: () => {
    UnistylesRuntime.setAdaptiveThemes(false);
    UnistylesRuntime.setTheme('dark');
    return (
      <PoNativeProvider style={styles.frame}>
        <View style={styles.screen}>
          <SpaceHostTrashView
            entries={TRASH_ENTRIES}
            onClose={() => undefined}
            onRestore={() => undefined}
            onRequestPurge={() => undefined}
            onCancelPurge={() => undefined}
            onConfirmPurge={() => undefined}
          />
        </View>
      </PoNativeProvider>
    );
  },
};

export const RecentlyDeletedCollisionAndPurge = {
  render: () => {
    UnistylesRuntime.setAdaptiveThemes(false);
    UnistylesRuntime.setTheme('dark');
    return (
      <PoNativeProvider style={styles.frame}>
        <View style={styles.screen}>
          <SpaceHostTrashView
            entries={TRASH_ENTRIES}
            collisionEntry={TRASH_ENTRIES[0]}
            confirmPurge={TRASH_ENTRIES[0]}
            onClose={() => undefined}
            onRestore={() => undefined}
            onRequestPurge={() => undefined}
            onCancelPurge={() => undefined}
            onConfirmPurge={() => undefined}
          />
        </View>
      </PoNativeProvider>
    );
  },
};

const NATIVE_SAMPLE_DRAFT: SpacePageDraftEntry = {
  key: 'studio\npersonal\nPlan.md',
  hostId: 'studio',
  spaceId: 'personal',
  path: 'Plan.md',
  status: 'clean',
  text: '# Plan\n\nShip the page-first Space workspace with `@space:personal/Plan.md` intact.\n\n- One-click page creation\n- Exact-byte SHA-256 save guards\n- Mobile quick-edit parity\n',
  baseText:
    '# Plan\n\nShip the page-first Space workspace with `@space:personal/Plan.md` intact.\n\n- One-click page creation\n- Exact-byte SHA-256 save guards\n- Mobile quick-edit parity\n',
  baseSha256: 'a'.repeat(64),
  activationGeneration: 1,
  draftVersion: 0,
};
const NATIVE_CONFLICT_DRAFT: SpacePageDraftEntry = {
  ...NATIVE_SAMPLE_DRAFT,
  status: 'conflict',
  text: '# Plan\n\nUpdated milestones from mobile while an agent also edited this file.\n',
  draftVersion: 2,
  errorMessage: 'This page changed elsewhere while you were editing. Your draft is safe.',
};

function NativePageReaderStory({ scheme }: { scheme: 'dark' | 'light' }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider style={styles.frame}>
      <View style={styles.screen}>
        <SpaceHostPageReaderView
          space="personal"
          spaceLabel="Personal"
          path="Plan.md"
          draft={NATIVE_SAMPLE_DRAFT}
          canWrite
          canDelete
          onBack={() => undefined}
          onEdit={() => undefined}
          onAddSubpage={() => undefined}
          onDelete={() => undefined}
        />
      </View>
    </PoNativeProvider>
  );
}

function NativeEditSheetConflictStory({ scheme }: { scheme: 'dark' | 'light' }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={styles.frame}>
        <SpaceHostEditSheet
          open
          path="Plan.md"
          draft={NATIVE_CONFLICT_DRAFT}
          onClose={() => undefined}
          onChangeText={() => undefined}
          onSave={() => undefined}
          onReloadLatest={() => undefined}
          onKeepMine={() => undefined}
          onSaveAsCopy={() => undefined}
          onRecreateHere={() => undefined}
          onDiscard={() => undefined}
        />
      </View>
    </PoNativeProvider>
  );
}

export const PageReaderDark = { render: () => <NativePageReaderStory scheme="dark" /> };
export const PageReaderLight = { render: () => <NativePageReaderStory scheme="light" /> };
export const EditSheetConflictDark = { render: () => <NativeEditSheetConflictStory scheme="dark" /> };
export const EditSheetConflictLight = { render: () => <NativeEditSheetConflictStory scheme="light" /> };
export const EditSheetKeyboardOpenDark = {
  render: () => {
    UnistylesRuntime.setAdaptiveThemes(false);
    UnistylesRuntime.setTheme('dark');
    return (
      <PoNativeProvider>
        <View style={styles.keyboardFrame}>
          <SpaceHostEditSheet
            open
            path="Plan.md"
            draft={{ ...NATIVE_SAMPLE_DRAFT, status: 'dirty', draftVersion: 1 }}
            onClose={() => undefined}
            onChangeText={() => undefined}
            onSave={() => undefined}
            onReloadLatest={() => undefined}
            onKeepMine={() => undefined}
            onSaveAsCopy={() => undefined}
            onRecreateHere={() => undefined}
            onDiscard={() => undefined}
          />
        </View>
      </PoNativeProvider>
    );
  },
};
export const PageReaderLargeTextLight = {
  render: () => {
    UnistylesRuntime.setAdaptiveThemes(false);
    UnistylesRuntime.setTheme('light');
    return (
      <PoNativeProvider style={styles.compactWidthFrame}>
        <View style={styles.screen}>
          <SpaceHostPageReaderView
            space="personal"
            spaceLabel="Personal"
            path="Quarterly-Product-Roadmap-And-Engineering-Plan.md"
            draft={NATIVE_SAMPLE_DRAFT}
            canWrite
            canDelete
            onBack={() => undefined}
            onEdit={() => undefined}
            onAddSubpage={() => undefined}
            onDelete={() => undefined}
          />
        </View>
      </PoNativeProvider>
    );
  },
};

export const EditSheetConflictKeyboard320Dark = {
  render: () => {
    UnistylesRuntime.setAdaptiveThemes(false);
    UnistylesRuntime.setTheme('dark');
    return (
      <PoNativeProvider>
        <View style={styles.compactKeyboardFrame}>
          <SpaceHostEditSheet
            open
            path="Plan.md"
            draft={NATIVE_CONFLICT_DRAFT}
            onClose={() => undefined}
            onChangeText={() => undefined}
            onSave={() => undefined}
            onReloadLatest={() => undefined}
            onKeepMine={() => undefined}
            onSaveAsCopy={() => undefined}
            onRecreateHere={() => undefined}
            onDiscard={() => undefined}
          />
        </View>
      </PoNativeProvider>
    );
  },
};

export const EditSheetCleanDark = {
  render: () => {
    UnistylesRuntime.setAdaptiveThemes(false);
    UnistylesRuntime.setTheme('dark');
    return (
      <PoNativeProvider>
        <View style={styles.frame}>
          <SpaceHostEditSheet
            open
            path="Plan.md"
            draft={NATIVE_SAMPLE_DRAFT}
            onClose={() => undefined}
            onChangeText={() => undefined}
            onSave={() => undefined}
            onReloadLatest={() => undefined}
            onKeepMine={() => undefined}
            onSaveAsCopy={() => undefined}
            onRecreateHere={() => undefined}
            onDiscard={() => undefined}
          />
        </View>
      </PoNativeProvider>
    );
  },
};

export const EditSheetCleanLight = {
  render: () => {
    UnistylesRuntime.setAdaptiveThemes(false);
    UnistylesRuntime.setTheme('light');
    return (
      <PoNativeProvider>
        <View style={styles.frame}>
          <SpaceHostEditSheet
            open
            path="Plan.md"
            draft={NATIVE_SAMPLE_DRAFT}
            onClose={() => undefined}
            onChangeText={() => undefined}
            onSave={() => undefined}
            onReloadLatest={() => undefined}
            onKeepMine={() => undefined}
            onSaveAsCopy={() => undefined}
            onRecreateHere={() => undefined}
            onDiscard={() => undefined}
          />
        </View>
      </PoNativeProvider>
    );
  },
};

export const EditSheetMissingDirtyDark = {
  render: () => {
    UnistylesRuntime.setAdaptiveThemes(false);
    UnistylesRuntime.setTheme('dark');
    return (
      <PoNativeProvider>
        <View style={styles.frame}>
          <SpaceHostEditSheet
            open
            path="Plan.md"
            draft={{ ...NATIVE_SAMPLE_DRAFT, status: 'missing', text: '# Local edit', draftVersion: 2 }}
            onClose={() => undefined}
            onChangeText={() => undefined}
            onSave={() => undefined}
            onReloadLatest={() => undefined}
            onKeepMine={() => undefined}
            onSaveAsCopy={() => undefined}
            onRecreateHere={() => undefined}
            onDiscard={() => undefined}
          />
        </View>
      </PoNativeProvider>
    );
  },
};

export const EditSheetSaveErrorDark = {
  render: () => {
    UnistylesRuntime.setAdaptiveThemes(false);
    UnistylesRuntime.setTheme('dark');
    return (
      <PoNativeProvider>
        <View style={styles.frame}>
          <SpaceHostEditSheet
            open
            path="Plan.md"
            draft={{
              ...NATIVE_SAMPLE_DRAFT,
              status: 'error',
              failedOp: 'save',
              text: '# Local edit',
              draftVersion: 2,
            }}
            onClose={() => undefined}
            onChangeText={() => undefined}
            onSave={() => undefined}
            onReloadLatest={() => undefined}
            onKeepMine={() => undefined}
            onSaveAsCopy={() => undefined}
            onRecreateHere={() => undefined}
            onDiscard={() => undefined}
          />
        </View>
      </PoNativeProvider>
    );
  },
};

export const EditSheetReadOnlyDirtyDark = {
  render: () => {
    UnistylesRuntime.setAdaptiveThemes(false);
    UnistylesRuntime.setTheme('dark');
    return (
      <PoNativeProvider>
        <View style={styles.frame}>
          <SpaceHostEditSheet
            open
            path="Plan.md"
            draft={{ ...NATIVE_SAMPLE_DRAFT, status: 'read_only', text: '# Local edit', draftVersion: 2 }}
            onClose={() => undefined}
            onChangeText={() => undefined}
            onSave={() => undefined}
            onReloadLatest={() => undefined}
            onKeepMine={() => undefined}
            onSaveAsCopy={() => undefined}
            onRecreateHere={() => undefined}
            onRetryAccess={() => undefined}
            onDiscard={() => undefined}
          />
        </View>
      </PoNativeProvider>
    );
  },
};

export const EditSheetDeniedDirtyDark = {
  render: () => {
    UnistylesRuntime.setAdaptiveThemes(false);
    UnistylesRuntime.setTheme('dark');
    return (
      <PoNativeProvider>
        <View style={styles.frame}>
          <SpaceHostEditSheet
            open
            path="Plan.md"
            draft={{ ...NATIVE_SAMPLE_DRAFT, status: 'denied', text: '# Local edit', draftVersion: 2 }}
            onClose={() => undefined}
            onChangeText={() => undefined}
            onSave={() => undefined}
            onReloadLatest={() => undefined}
            onKeepMine={() => undefined}
            onSaveAsCopy={() => undefined}
            onRecreateHere={() => undefined}
            onRetryAccess={() => undefined}
            onDiscard={() => undefined}
          />
        </View>
      </PoNativeProvider>
    );
  },
};

export const PageReaderCleanMissingLight = {
  render: () => {
    UnistylesRuntime.setAdaptiveThemes(false);
    UnistylesRuntime.setTheme('light');
    return (
      <PoNativeProvider style={styles.frame}>
        <View style={styles.screen}>
          <SpaceHostPageReaderView
            space="personal"
            spaceLabel="Personal"
            path="Gone.md"
            draft={{ ...NATIVE_SAMPLE_DRAFT, path: 'Gone.md', status: 'missing', text: '', baseText: '' }}
            canWrite={false}
            canDelete={false}
            onBack={() => undefined}
            onEdit={() => undefined}
          />
        </View>
      </PoNativeProvider>
    );
  },
};

export const PageReaderDirtyMissingDark = {
  render: () => {
    UnistylesRuntime.setAdaptiveThemes(false);
    UnistylesRuntime.setTheme('dark');
    return (
      <PoNativeProvider style={styles.frame}>
        <View style={styles.screen}>
          <SpaceHostPageReaderView
            space="personal"
            spaceLabel="Personal"
            path="Plan.md"
            draft={{ ...NATIVE_SAMPLE_DRAFT, status: 'missing', text: '# Unsaved', draftVersion: 2 }}
            canWrite
            canDelete={false}
            onBack={() => undefined}
            onEdit={() => undefined}
          />
        </View>
      </PoNativeProvider>
    );
  },
};

export const EmptyWritableLight = {
  render: () => {
    UnistylesRuntime.setAdaptiveThemes(false);
    UnistylesRuntime.setTheme('light');
    return (
      <PoNativeProvider style={styles.frame}>
        <View style={styles.screen}>
          <SpaceHostPageView
            spaces={PERSONAL}
            space="personal"
            onSpaceChange={() => undefined}
            listing={{ items: [] }}
            onRetry={() => undefined}
            onOpen={() => undefined}
            onCreatePage={() => undefined}
            onOpenTemplates={() => undefined}
          />
        </View>
      </PoNativeProvider>
    );
  },
};

export const EmptyFoldersOnlyDark = {
  render: () => {
    UnistylesRuntime.setAdaptiveThemes(false);
    UnistylesRuntime.setTheme('dark');
    return (
      <PoNativeProvider style={styles.frame}>
        <View style={styles.screen}>
          <SpaceHostPageView
            spaces={PERSONAL}
            space="personal"
            onSpaceChange={() => undefined}
            listing={{ items: [], folders: [{ path: 'archive', name: 'archive', modifiedAt: 100 }] }}
            onRetry={() => undefined}
            onOpen={() => undefined}
            onCreatePage={() => undefined}
            onOpenTemplates={() => undefined}
          />
        </View>
      </PoNativeProvider>
    );
  },
};

export const MultiHostListLight = {
  render: () => {
    UnistylesRuntime.setAdaptiveThemes(false);
    UnistylesRuntime.setTheme('light');
    return (
      <PoNativeProvider style={styles.frame}>
        <View style={styles.screen}>
          <SpaceHostPageView
            spaces={[...PERSONAL, { id: 'team', label: 'Team' }]}
            space="personal"
            onSpaceChange={() => undefined}
            hostLabel="MacBook Pro"
            pageHosts={[
              { id: '111111aaaa', label: 'MacBook Pro' },
              { id: '111111bbbb', label: 'MacBook Pro' },
            ]}
            activeHostId="111111aaaa"
            onSwitchHost={() => undefined}
            listing={{ items }}
            onRetry={() => undefined}
            onOpen={() => undefined}
            onCreatePage={() => undefined}
            onOpenTemplates={() => undefined}
          />
        </View>
      </PoNativeProvider>
    );
  },
};

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  frame: { width: 390, height: 844, backgroundColor: theme.colors.bg },
  keyboardFrame: { width: 390, height: 520, backgroundColor: theme.colors.bg },
  compactKeyboardFrame: { width: 320, height: 520, backgroundColor: theme.colors.bg },
  compactWidthFrame: { width: 320, height: 844, backgroundColor: theme.colors.bg },
  screen: { flex: 1, paddingTop: theme.spacing(4) },
}));
