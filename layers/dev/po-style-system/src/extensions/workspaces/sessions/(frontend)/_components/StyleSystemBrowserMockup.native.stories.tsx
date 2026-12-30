/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * finding a bare `const meta`. Design target for the phone's style system
 * screen: preview first, built for browsing. Marking and feedback live in
 * Author, so the bottom bar hands the story over with one Author this story
 * button, as on web. Everything else opens a bottom sheet, one sheet per
 * story because each sheet covers the screen. A sheet is drawn as its open
 * surface (the SheetFrame chrome around the real Sheet parts) rather than the
 * modal, because the web renderer clips BottomSheetModal to the bottom third
 * of the screen, as PromptsSheet shows. Presentation only; the preview is a
 * fixture standing in for the frozen render image.
 */
import {
  Button,
  CheckIcon,
  ChevronDownIcon,
  CopyButton,
  Dot,
  DownloadIcon,
  EmptyState,
  fontOf,
  ImageIcon,
  Input,
  KebabIcon,
  Label,
  ListRow,
  PoNativeProvider,
  RefreshIcon,
  SectionLabel,
  SegmentedControl,
  SheetBody,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  SlidersIcon,
  Spinner,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { type ReactNode, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

type Scheme = 'dark' | 'light';
type MockState = 'built' | 'unsaved' | 'nothing' | 'discovering';

const BUTTON = 'packages/core/po-web-components/src/components/Button.stories.tsx';
const THEMES = [
  { value: '', label: 'Default' },
  { value: 'po-one-light', label: 'Light' },
  { value: 'po-nord-dark', label: 'Dark' },
];
const ISSUES = [
  { path: 'apps/broken/style-system.config.yaml', message: 'Unknown preset: missing' },
  { path: 'layers/old/style-system.config.yaml', message: 'Story file not found' },
];

function Phone({ scheme = 'dark', children }: { scheme?: Scheme; children: ReactNode }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  // ponytail: tsc sees src/types/unistyles.native.d.ts, but this package's oxlint type pass does not and types
  // setTheme as never. Drop the cast once the lint program includes the augmentation.
  UnistylesRuntime.setTheme(scheme as never);
  return (
    <PoNativeProvider>
      <View style={styles.screen}>{children}</View>
    </PoNativeProvider>
  );
}

function Mono({ children, dim = false }: { children: ReactNode; dim?: boolean }) {
  return (
    <Text numberOfLines={1} style={[styles.mono, dim && styles.dim]}>
      {children}
    </Text>
  );
}

/** Stands in for the built story: the Button grid a real render would show. */
function PreviewFixture() {
  return (
    <View style={styles.preview} accessibilityLabel="Story preview">
      {(['sm', 'md', 'lg'] as const).map((size) => (
        <View key={size} style={styles.previewRow}>
          {(['primary', 'outline', 'ghost'] as const).map((variant) => (
            <Button key={variant} size={size} variant={variant}>
              Button
            </Button>
          ))}
        </View>
      ))}
    </View>
  );
}

function Main({ state = 'built' }: { state?: MockState }) {
  const chosen = state !== 'nothing' && state !== 'discovering';

  return (
    <>
      <View style={styles.content}>
        <View style={styles.topRow}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Change component, story, project or theme"
            disabled={state === 'discovering'}
            style={styles.picker}
          >
            <View style={styles.pickerText}>
              <Text numberOfLines={1} style={[styles.title, !chosen && styles.dim]}>
                {state === 'discovering'
                  ? 'Discovering components'
                  : chosen
                    ? 'Components/Button'
                    : 'Choose a component'}
              </Text>
              <Text numberOfLines={1} style={styles.meta}>
                {state === 'discovering'
                  ? 'Reading style system configs'
                  : chosen
                    ? 'Playground · apps/dashboard · Default theme'
                    : '24 components, 2 filters on'}
              </Text>
            </View>
            <ChevronDownIcon size={14} color="faint" />
          </Pressable>
          <Button variant="outline" size="md" accessibilityLabel="Filters, 2 on" disabled={state === 'discovering'}>
            <SlidersIcon size={14} />
            <Text style={styles.count}>2</Text>
          </Button>
        </View>

        {state === 'discovering' ? (
          <View style={styles.center}>
            <Spinner label="Discovering style systems" />
            <Text style={styles.meta}>Discovering style systems in this workspace</Text>
          </View>
        ) : !chosen ? (
          <EmptyState title="Pick a component to preview it" description="Previews build only after you choose one.">
            <Button variant="primary">Choose a component</Button>
          </EmptyState>
        ) : (
          <>
            <View style={styles.statusRow}>
              <Text numberOfLines={1} style={[styles.meta, styles.grow, state === 'unsaved' && styles.caution]}>
                {state === 'unsaved' ? 'Save changes to preview' : 'Built from saved source'}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`${ISSUES.length} discovery issues`}
                style={styles.issue}
              >
                <Dot tone="yellow" />
                <Text style={styles.meta}>{`${ISSUES.length} issues`}</Text>
              </Pressable>
              <Button variant="ghost" size="sm" disabled={state === 'unsaved'}>
                Refresh
              </Button>
              <Button variant="ghost" size="icon-md" accessibilityLabel="More preview actions">
                <KebabIcon size={14} />
              </Button>
            </View>
            <PreviewFixture />
          </>
        )}
      </View>

      {chosen ? (
        <View style={styles.footer}>
          <Text style={[styles.meta, styles.grow]}>Mark it up and send feedback in Author.</Text>
          <Button variant="primary" size="lg">
            Author this story
          </Button>
        </View>
      ) : null}
    </>
  );
}

function WithSheet({ title, header, children }: { title: string; header?: ReactNode; children: ReactNode }) {
  return (
    <Phone>
      <View style={styles.behind}>
        <Main state="built" />
      </View>
      <View style={styles.sheet}>
        <View style={styles.handle} />
        <SheetHeader closeLabel={`Close ${title.toLowerCase()}`}>
          <SheetTitle>{title}</SheetTitle>
          {header}
        </SheetHeader>
        {children}
      </View>
    </Phone>
  );
}

const check = <CheckIcon size={14} color="green" />;

function RenderSettings() {
  const [theme, setTheme] = useState('');
  return (
    <WithSheet title="Components/Button">
      <SheetBody>
        <SectionLabel>Story</SectionLabel>
        <View style={styles.rows}>
          <ListRow title="Playground" selected trailing={check} onPress={() => undefined} disclosure={false} />
          <ListRow title="Disabled" onPress={() => undefined} disclosure={false} />
        </View>
        <Label>Theme</Label>
        <SegmentedControl accessibilityLabel="Preview theme" options={THEMES} value={theme} onValueChange={setTheme} />
        <View style={styles.rows}>
          <ListRow title="Project" description="apps/dashboard" onPress={() => undefined} disclosure />
          <ListRow title="Choose another component" onPress={() => undefined} disclosure />
        </View>
      </SheetBody>
    </WithSheet>
  );
}

function ComponentPicker() {
  const groups = [
    {
      name: 'po-web-components',
      rows: [
        ['Components/Button', 2],
        ['Components/Badge', 3],
        ['Components/Dialog', 4],
        ['Components/Tabs', 2],
      ],
    },
    {
      name: 'po-style-system',
      rows: [
        ['StyleSystem/Browser', 3],
        ['StyleSystem/Combobox', 1],
      ],
    },
  ] as const;
  return (
    <WithSheet title="Component">
      <SheetBody>
        <Input accessibilityLabel="Search components" placeholder="Search components" />
        {groups.map((group) => (
          <View key={group.name} style={styles.group}>
            <Mono dim>{group.name}</Mono>
            <View style={styles.rows}>
              {group.rows.map(([title, stories]) => (
                <ListRow
                  key={title}
                  title={title}
                  selected={title === 'Components/Button'}
                  onPress={() => undefined}
                  disclosure={false}
                  trailing={
                    <View style={styles.trailing}>
                      <Text style={styles.meta}>{stories === 1 ? '1 story' : `${stories} stories`}</Text>
                      {title === 'Components/Button' ? check : null}
                    </View>
                  }
                />
              ))}
            </View>
          </View>
        ))}
      </SheetBody>
      <SheetFooter>Showing 18 of 24, filters on</SheetFooter>
    </WithSheet>
  );
}

function ProjectPicker() {
  const projects = [
    { path: 'apps/dashboard', detail: 'web-app preset, vite-react, 1280 × 800', selected: true },
    { path: 'packages/clients/po-native', detail: 'native-app preset, snapshot only, 393 × 852' },
    { path: 'packages/core/po-web-components', detail: 'po-components preset, vite-react' },
    { path: 'apps/broken', detail: 'Config unreadable: unknown preset', disabled: true },
  ];
  return (
    <WithSheet title="Render with project">
      <SheetBody>
        <SheetDescription>Components/Button has no project config. Choose a project that uses it.</SheetDescription>
        <View style={styles.rows}>
          {projects.map((entry) => (
            <ListRow
              key={entry.path}
              title={<Mono>{entry.path}</Mono>}
              description={entry.detail}
              selected={entry.selected}
              disabled={entry.disabled}
              trailing={entry.selected ? check : null}
              onPress={() => undefined}
              disclosure={false}
            />
          ))}
        </View>
      </SheetBody>
    </WithSheet>
  );
}

function Filters() {
  const folders = [
    { path: 'All folders', count: 24 },
    { path: 'packages/core/po-web-components', count: 18, selected: true },
    { path: 'layers/dev/po-style-system', count: 3 },
    { path: 'layers/agent/po-team', count: 3 },
  ];
  const tags = ['style-system', 'mockup', 'native', 'dashboard'];
  return (
    <WithSheet
      title="Filters"
      header={
        <Button variant="ghost" size="sm">
          Clear
        </Button>
      }
    >
      <SheetBody>
        <SectionLabel>Folder</SectionLabel>
        <View style={styles.rows}>
          {folders.map((entry) => (
            <ListRow
              key={entry.path}
              title={entry.path === 'All folders' ? entry.path : <Mono>{entry.path}</Mono>}
              selected={entry.selected}
              onPress={() => undefined}
              disclosure={false}
              trailing={
                <View style={styles.trailing}>
                  <Text style={styles.meta}>{entry.count}</Text>
                  {entry.selected ? check : null}
                </View>
              }
            />
          ))}
        </View>
        <SectionLabel>Tags</SectionLabel>
        <View style={styles.chips}>
          {tags.map((tag) => (
            <Button
              key={tag}
              size="sm"
              variant={tag === 'style-system' ? 'secondary' : 'outline'}
              accessibilityState={{ selected: tag === 'style-system' }}
              accessibilityLabel={`Tag ${tag}`}
            >
              {tag}
            </Button>
          ))}
        </View>
      </SheetBody>
      <SheetFooter>
        <Button variant="primary" size="lg">
          Show 18 components
        </Button>
      </SheetFooter>
    </WithSheet>
  );
}

function MoreActions() {
  const actions = [
    { label: 'Attach image to composer', icon: <ImageIcon size={16} /> },
    { label: 'Share PNG', icon: <DownloadIcon size={16} /> },
    { label: 'Scan again', icon: <RefreshIcon size={16} /> },
  ];
  return (
    <WithSheet title="Components/Button, Playground">
      <SheetBody>
        <Mono dim>{BUTTON}</Mono>
        <View style={styles.rows}>
          {actions.map((action) => (
            <ListRow
              key={action.label}
              title={action.label}
              leading={action.icon}
              onPress={() => undefined}
              disclosure={false}
            />
          ))}
          <ListRow
            title="Copy story path"
            trailing={<CopyButton text={BUTTON} label="story path" />}
            disclosure={false}
          />
        </View>
      </SheetBody>
    </WithSheet>
  );
}

function DiscoveryIssues() {
  return (
    <WithSheet title="2 discovery issues">
      <SheetBody>
        <SheetDescription>These configs were skipped. Everything else is listed.</SheetDescription>
        <View style={styles.rows}>
          {ISSUES.map((entry) => (
            <ListRow
              key={entry.path}
              leading={<Dot tone="yellow" />}
              title={<Mono>{entry.path}</Mono>}
              description={entry.message}
            />
          ))}
        </View>
      </SheetBody>
      <SheetFooter>
        <Button variant="outline">Scan again</Button>
      </SheetFooter>
    </WithSheet>
  );
}

const meta = {
  title: 'StyleSystem/Design/Browser (native)',
  component: Main,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;

export const Playground = {
  render: () => (
    <Phone>
      <Main />
    </Phone>
  ),
};
export const PlaygroundLight = {
  render: () => (
    <Phone scheme="light">
      <Main />
    </Phone>
  ),
};
export const Built = {
  render: () => (
    <Phone>
      <Main state="built" />
    </Phone>
  ),
};
export const UnsavedSource = {
  render: () => (
    <Phone>
      <Main state="unsaved" />
    </Phone>
  ),
};
export const NothingChosen = {
  render: () => (
    <Phone>
      <Main state="nothing" />
    </Phone>
  ),
};
export const Discovering = {
  render: () => (
    <Phone>
      <Main state="discovering" />
    </Phone>
  ),
};
export const RenderSettingsSheet = { render: () => <RenderSettings /> };
export const ComponentSheet = { render: () => <ComponentPicker /> };
export const ProjectSheet = { render: () => <ProjectPicker /> };
export const FiltersSheet = { render: () => <Filters /> };
export const MoreSheet = { render: () => <MoreActions /> };
export const DiscoveryIssuesSheet = { render: () => <DiscoveryIssues /> };

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  screen: { width: 402, minHeight: 852, backgroundColor: theme.colors.bg },
  behind: { flex: 1, opacity: 0.35 },
  sheet: {
    position: 'absolute',
    right: 0,
    bottom: 0,
    left: 0,
    paddingBottom: theme.spacing(4),
    borderTopLeftRadius: theme.borderRadius.lg,
    borderTopRightRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors.rail,
  },
  handle: {
    alignSelf: 'center',
    width: 32,
    height: 4,
    marginVertical: theme.spacing(2),
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.border,
  },
  content: { flex: 1, gap: theme.spacing(3), padding: theme.spacing(4) },
  topRow: { flexDirection: 'row', alignItems: 'stretch', gap: theme.spacing(2) },
  picker: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
    paddingHorizontal: theme.spacing(3),
    paddingVertical: theme.spacing(2),
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors.panel,
  },
  pickerText: { flex: 1, minWidth: 0, gap: theme.spacing(0.5) },
  title: {
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    lineHeight: theme.lineHeight.lg,
    fontWeight: theme.fontWeight.semibold,
  },
  meta: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  mono: {
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  dim: { color: theme.colors.dim },
  caution: { color: theme.colors.magenta },
  count: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.semibold,
  },
  grow: { flex: 1, minWidth: 0 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: theme.spacing(2) },
  statusRow: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  issue: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(1), minHeight: 28 },
  preview: {
    flex: 1,
    minHeight: 360,
    alignItems: 'center',
    justifyContent: 'center',
    gap: theme.spacing(4),
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors.panel,
  },
  previewRow: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(4) },
  footer: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
    padding: theme.spacing(4),
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: theme.colors.border,
    backgroundColor: theme.colors.rail,
  },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing(2) },
  rows: {
    overflow: 'hidden',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.lg,
  },
  group: { gap: theme.spacing(2) },
  trailing: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
}));
