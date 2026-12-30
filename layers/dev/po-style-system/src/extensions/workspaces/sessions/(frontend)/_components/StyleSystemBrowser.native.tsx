import { t, useT } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';
import {
  Button,
  CheckIcon,
  ChevronDownIcon,
  Dot,
  EmptyState,
  fontOf,
  Input,
  Label,
  ListRow,
  LoadingState,
  PaletteIcon,
  RefreshIcon,
  SectionLabel,
  SegmentedControl,
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  ShowMore,
  SlidersIcon,
  Spinner,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { type ReactNode, useEffect, useMemo, useState } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { PREVIEW_THEMES } from '../../../../../constants/previewThemes';
import type { StyleSystemCatalogView } from '../../../../../types/styleSystemCatalog';
import { styleSystemCatalog } from '../_lib/previewApi.native';
import {
  authorSourceActionSlot,
  browserSelection,
  componentMatchGroups,
  componentSearchIndex,
  filteredComponents,
  forgetBrowserSelection,
  searchComponentIndex,
  rememberBrowserSelection,
  storyFolders,
  type BrowserSelection,
} from '../_lib/styleSystemBrowser';
import { ShowDetails } from './ShowDetails.native';
import { StoryPreviewPanel } from './StoryPreviewPanel.native';

type SheetKind = 'settings' | 'component' | 'project' | 'filters' | 'issues';

const THEME_OPTIONS = [
  {
    value: '',
    get label() {
      return t('styleSystem.ui.default', 'Default');
    },
  },
  ...PREVIEW_THEMES.map(({ name }) => ({
    value: name,
    get label() {
      return name === 'po-one-light' ? t('styleSystem.ui.light', 'Light') : t('styleSystem.ui.dark', 'Dark');
    },
  })),
];
/** Matches shown initially and per reveal; a phone list pages in screenfuls, not a handful. */
export const MATCH_PAGE_SIZE = 25;
/** Apple's and Google's minimum tap target, for the raw pressables this screen draws itself. */
const MIN_TAP_TARGET = 44;
/** The issues pill keeps a dense 28pt visual row; hitSlop pads its tap target to 44pt. */
const ISSUE_HEIGHT = 28;
const ISSUE_SLOP = (MIN_TAP_TARGET - ISSUE_HEIGHT) / 2;
const components = (count: number): string =>
  count === 1
    ? t('styleSystem.ui.1Component', '1 component')
    : t('styleSystem.ui.componentCount', '{count} components', { count });

export function styleSystemTab() {
  return {
    id: 'style-system',
    get label() {
      return t('styleSystem.ui.styleSystem', 'Style system');
    },
    panel: StyleSystemBrowser,
    onClose: forgetBrowserSelection,
  };
}

function Mono({ children, dim = false }: { children: ReactNode; dim?: boolean }) {
  return (
    <Text numberOfLines={1} style={[styles.mono, dim && styles.dim]}>
      {children}
    </Text>
  );
}

const check = <CheckIcon size={14} color="green" />;

export function StyleSystemBrowser(props: WebPluginSlotProps & { initialCatalog?: StyleSystemCatalogView }) {
  const t = useT();
  const [selection, setSelection] = useState(() => browserSelection(props.sessionId));
  const [catalog, setCatalog] = useState(props.initialCatalog);
  const [loading, setLoading] = useState(props.initialCatalog === undefined);
  const [error, setError] = useState('');
  const [detail, setDetail] = useState('');
  const [revision, setRevision] = useState(0);
  const [sheet, setSheet] = useState<SheetKind>();
  const [query, setQuery] = useState('');
  // A rescan keeps the list on screen; only another session's catalog is wrong to show.
  const [catalogSession, setCatalogSession] = useState(props.sessionId);
  if (catalogSession !== props.sessionId) {
    setCatalogSession(props.sessionId);
    setCatalog(undefined);
  }
  const index = useMemo(() => componentSearchIndex(catalog?.components ?? []), [catalog]);
  const results = useMemo(
    () => (catalog ? filteredComponents(catalog, selection) : []),
    [catalog, selection.folder, selection.tags],
  );
  const matches = useMemo(
    () => searchComponentIndex(index, { folder: selection.folder, tags: selection.tags }, query),
    [index, selection.folder, selection.tags, query],
  );
  const [reveal, setReveal] = useState<{
    matches: typeof matches;
    count: number;
  }>();
  const visibleCount = reveal?.matches === matches ? reveal.count : MATCH_PAGE_SIZE;
  const groups = useMemo(() => componentMatchGroups(matches, visibleCount), [matches, visibleCount]);
  const shownCount = Math.min(visibleCount, matches.length);
  useEffect(() => setSelection(browserSelection(props.sessionId)), [props.sessionId]);
  useEffect(() => {
    if (props.initialCatalog !== undefined && revision === 0) return;
    setError('');
    setDetail('');
    if (props.sessionId === null) {
      setLoading(false);
      setCatalog(undefined);
      return;
    }
    let current = true;
    setLoading(true);
    void styleSystemCatalog(props.sessionId, { refresh: revision > 0 })
      .then((result) => {
        if (!current) return;
        if (result.ok) setCatalog(result.catalog);
        else {
          setError(result.error);
          setDetail(result.detail);
        }
      })
      .catch((reason: unknown) => {
        if (!current) return;
        setError(t('styleSystem.ui.couldNotScanForStories', "Couldn't scan for stories."));
        setDetail(reason instanceof Error ? reason.message : String(reason));
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [props.sessionId, props.initialCatalog, revision]);
  const update = (patch: Partial<BrowserSelection>) => {
    const next = { ...selection, ...patch };
    rememberBrowserSelection(props.sessionId, next);
    setSelection(next);
  };
  const open = (kind: SheetKind) => {
    setQuery('');
    setReveal(undefined);
    setSheet(kind);
  };
  const close = () => setSheet(undefined);
  const scanAgain = () => {
    close();
    setRevision((value) => value + 1);
  };
  const component = catalog?.components.find((entry) => entry.storyPath === selection.storyPath);
  const project = catalog?.projects.find((entry) => entry.appPath === selection.appPath);
  const action = props.sessionId !== null ? props.slotData(authorSourceActionSlot)[0]?.data : undefined;
  const filterCount = (selection.folder === '' ? 0 : 1) + selection.tags.length;
  const issueCount = catalog?.diagnostics.length ?? 0;
  // Remembered per session with the rest of the selection, like web, so it survives closing the tab.
  const theme = selection.theme ?? '';
  const themeLabel =
    THEME_OPTIONS.find((entry) => entry.value === theme)?.label ?? t('styleSystem.ui.default', 'Default');
  const chooseComponent = (storyPath: string) => {
    const chosen = catalog?.components.find((entry) => entry.storyPath === storyPath);
    if (chosen === undefined) return;
    update({
      storyPath,
      appPath: chosen.projectPath ?? '',
      storyExport:
        chosen.exports.find((entry) => entry.exportName === 'Playground')?.exportName ??
        chosen.exports[0]?.exportName ??
        '',
    });
    close();
  };
  const openInAuthor =
    action === undefined || props.sessionId === null || component === undefined
      ? undefined
      : () =>
          props.openTransientTab(
            action.createTab({
              sessionId: props.sessionId!,
              path: component.storyPath,
              preview:
                project === undefined || selection.storyExport === ''
                  ? undefined
                  : {
                      appPath: project.appPath,
                      storyExport: selection.storyExport,
                      snapshot: project.bundler !== undefined && project.bundler !== 'vite-react',
                    },
            }),
          );
  const previewMounted =
    component !== undefined && project !== undefined && project.error === undefined && selection.storyExport !== '';

  const header = (
    <View style={styles.topRow}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t(
          'styleSystem.ui.changeComponentStoryProjectOrTheme',
          'Change component, story, project or theme',
        )}
        disabled={catalog === undefined}
        onPress={() => open(component === undefined ? 'component' : 'settings')}
        style={styles.picker}
      >
        <View style={styles.grow}>
          <Text numberOfLines={1} style={[styles.title, component === undefined && styles.dim]}>
            {catalog === undefined
              ? t('styleSystem.ui.discoveringComponents', 'Discovering components')
              : (component?.title ?? t('styleSystem.ui.chooseAComponent', 'Choose a component'))}
          </Text>
          <Text numberOfLines={1} style={styles.meta}>
            {catalog === undefined
              ? t('styleSystem.ui.readingStyleSystemConfigs', 'Reading style system configs')
              : component === undefined
                ? `${components(results.length)}${filterCount === 0 ? '' : filterCount === 1 ? t('styleSystem.ui.1FilterOn', ', 1 filter on') : t('styleSystem.ui.activeFilterCount', ', {count} filters on', { count: filterCount })}`
                : t('styleSystem.ui.selectionSummary', '{story} · {project} · {theme} theme', {
                    story: selection.storyExport || t('styleSystem.ui.noStory', 'No story'),
                    project: selection.appPath || t('styleSystem.ui.noProject', 'No project'),
                    theme: themeLabel,
                  })}
          </Text>
        </View>
        <ChevronDownIcon size={14} color="faint" />
      </Pressable>
      <Button
        variant="outline"
        size="md"
        accessibilityLabel={t('styleSystem.ui.filterCount', 'Filters, {count} on', { count: filterCount })}
        disabled={catalog === undefined || catalog.components.length === 0}
        onPress={() => open('filters')}
      >
        <SlidersIcon size={14} />
        {filterCount === 0 ? null : <Text style={styles.count}>{filterCount}</Text>}
      </Button>
    </View>
  );
  const issues =
    issueCount === 0 && catalog?.truncated !== true ? null : (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t('styleSystem.ui.discoveryIssueCount', '{count} discovery issues', { count: issueCount })}
        onPress={() => open('issues')}
        hitSlop={ISSUE_SLOP}
        style={styles.issue}
      >
        <Dot tone="yellow" />
        <Text style={styles.meta}>
          {issueCount === 1
            ? t('styleSystem.ui.1Issue', '1 issue')
            : t('styleSystem.ui.issueCount', '{count} issues', { count: issueCount })}
        </Text>
      </Pressable>
    );
  // With a preview open the page has no room for a banner, so a failed rescan reports beside the issues.
  const statusEnd =
    error === '' ? (
      issues
    ) : (
      <>
        {issues}
        <Text accessibilityRole="alert" numberOfLines={1} style={[styles.meta, styles.shrink]}>
          {error}
        </Text>
        <Button variant="outline" size="sm" disabled={loading} onPress={scanAgain}>
          {t('styleSystem.ui.tryAgain', 'Try again')}
        </Button>
      </>
    );
  // The landing shows this list directly; once a preview is open the component sheet reuses it for switching.
  const componentList = (
    <>
      <Input
        accessibilityLabel={t('styleSystem.ui.searchComponents', 'Search components')}
        placeholder={t('styleSystem.ui.searchComponents', 'Search components')}
        value={query}
        onChangeText={setQuery}
      />
      {groups.map(({ group, rows }) => (
        <View key={group} style={styles.group}>
          <Mono dim>{group}</Mono>
          <View style={styles.rows}>
            {rows.map((entry) => (
              <ListRow
                key={entry.storyPath}
                title={entry.title}
                selected={entry.storyPath === selection.storyPath}
                disclosure={false}
                onPress={() => chooseComponent(entry.storyPath)}
                trailing={
                  <View style={styles.trailing}>
                    <Text style={styles.meta}>
                      {entry.exports.length === 1
                        ? t('styleSystem.ui.1Story', '1 story')
                        : t('styleSystem.ui.storyCount', '{count} stories', {
                            count: entry.exports.length,
                          })}
                    </Text>
                    {entry.storyPath === selection.storyPath ? check : null}
                  </View>
                }
              />
            ))}
          </View>
        </View>
      ))}
      {matches.length === 0 ? (
        <Text style={styles.meta}>{t('styleSystem.ui.nothingMatchesThatFilter', 'Nothing matches that filter')}</Text>
      ) : null}
      {shownCount < matches.length ? (
        <ShowMore
          label={t('styleSystem.ui.showMore', 'Show more')}
          summary={t('styleSystem.ui.shownMatches', 'Showing {shown} of {count} matches', {
            shown: shownCount,
            count: matches.length,
          })}
          onPress={() =>
            setReveal({
              matches,
              count: visibleCount + MATCH_PAGE_SIZE,
            })
          }
        />
      ) : null}
    </>
  );
  return (
    <View style={styles.screen}>
      {previewMounted ? (
        <StoryPreviewPanel
          key={`${props.sessionId}:${selection.appPath}:${selection.storyPath}:${selection.storyExport}`}
          {...props}
          seed={{
            appPath: selection.appPath,
            storyPath: selection.storyPath,
            storyExport: selection.storyExport,
            snapshot: project.bundler !== undefined && project.bundler !== 'vite-react',
            source: { path: selection.storyPath, hasUnsavedChanges: false },
          }}
          chrome={{
            header,
            theme,
            moreActions: [
              {
                label: t('styleSystem.ui.scanAgain', 'Scan again'),
                onPress: scanAgain,
                icon: <RefreshIcon size={16} />,
              },
            ],
            statusEnd,
            // Marking and feedback live in Author; without it the panel keeps its own composer.
            footer:
              openInAuthor === undefined ? undefined : (
                <View style={styles.footer}>
                  <Text style={[styles.meta, styles.grow]}>
                    {t('styleSystem.ui.markItUpAndSendFeedbackIn', 'Mark it up and send feedback in Author.')}
                  </Text>
                  <Button variant="primary" size="lg" onPress={openInAuthor}>
                    {t('styleSystem.ui.authorThisStory', 'Author this story')}
                  </Button>
                </View>
              ),
          }}
        />
      ) : (
        <View style={styles.content}>
          {header}
          {props.sessionId === null ? (
            <Text style={styles.meta}>
              {t('styleSystem.ui.selectASessionToBrowseItsStyle', 'Select a session to browse its style systems.')}
            </Text>
          ) : null}
          {error === '' ? null : catalog === undefined ? (
            <EmptyState
              size="page"
              tone="error"
              title={error}
              action={{ label: t('styleSystem.ui.tryAgain', 'Try again'), onAction: scanAgain }}
            >
              <ShowDetails detail={detail} />
            </EmptyState>
          ) : (
            <View style={styles.banner}>
              <View style={styles.statusRow}>
                <Text accessibilityRole="alert" style={[styles.bannerText, styles.grow]}>
                  {error}
                </Text>
                <Button variant="outline" size="sm" disabled={loading} onPress={scanAgain}>
                  {t('styleSystem.ui.tryAgain', 'Try again')}
                </Button>
              </View>
              <ShowDetails detail={detail} />
            </View>
          )}
          {catalog === undefined ? (
            loading ? (
              <LoadingState
                size="page"
                label={t(
                  'styleSystem.ui.discoveringStyleSystemsInThisWorkspace',
                  'Discovering style systems in this workspace',
                )}
              />
            ) : null
          ) : (
            <>
              <View style={styles.statusRow}>
                <Text numberOfLines={1} style={[styles.meta, styles.grow]}>
                  {component === undefined
                    ? t('styleSystem.ui.workspaceComponents', '{components} in this workspace', {
                        components: components(catalog.components.length),
                      })
                    : component.storyPath}
                </Text>
                {issues}
                {loading ? (
                  <Spinner label={t('styleSystem.ui.discoveringStyleSystems', 'Discovering style systems')} />
                ) : (
                  <Button
                    variant="ghost"
                    size="sm"
                    accessibilityLabel={t('styleSystem.ui.scanAgain', 'Scan again')}
                    onPress={scanAgain}
                  >
                    <RefreshIcon size={14} />
                  </Button>
                )}
              </View>
              {catalog.components.length === 0 ? (
                <EmptyState
                  testID="style-system-no-stories"
                  icon={<PaletteIcon size={20} />}
                  title={t('styleSystem.ui.noStoriesFound', 'No stories found')}
                  description={t(
                    'styleSystem.ui.addAStoriesTsxFileNextTo',
                    'Add a *.stories.tsx file next to a component, then scan again.',
                  )}
                  action={{ label: t('styleSystem.ui.scanAgain', 'Scan again'), onAction: scanAgain }}
                />
              ) : component === undefined ? (
                <ScrollView contentContainerStyle={styles.list} keyboardShouldPersistTaps="handled">
                  {componentList}
                </ScrollView>
              ) : (
                <EmptyState
                  title={
                    selection.storyExport === ''
                      ? t('styleSystem.ui.chooseAStoryToRender', 'Choose a story to render')
                      : t('styleSystem.ui.chooseAProjectToRenderIt', 'Choose a project to render it')
                  }
                  description={
                    component.projectPath === undefined && selection.appPath === ''
                      ? t(
                          'styleSystem.ui.thisComponentHasNoProjectConfigChoose',
                          'This component has no project config. Choose a consuming project to render it.',
                        )
                      : t(
                          'styleSystem.ui.pickTheStoryAndProjectThisPreview',
                          'Pick the story and project this preview builds with.',
                        )
                  }
                >
                  <Button variant="primary" onPress={() => open(selection.storyExport === '' ? 'settings' : 'project')}>
                    {selection.storyExport === ''
                      ? t('styleSystem.ui.chooseAStory', 'Choose a story')
                      : t('styleSystem.ui.chooseAProject', 'Choose a project')}
                  </Button>
                </EmptyState>
              )}
            </>
          )}
        </View>
      )}

      {sheet === undefined || catalog === undefined ? null : (
        <Sheet open onOpenChange={(value) => !value && close()}>
          <SheetContent>
            {sheet === 'settings' && component !== undefined ? (
              <>
                <SheetHeader closeLabel={t('styleSystem.ui.closeRenderSettings', 'Close render settings')}>
                  <SheetTitle>{component.title}</SheetTitle>
                </SheetHeader>
                <SheetBody>
                  <SectionLabel>{t('styleSystem.ui.story', 'Story')}</SectionLabel>
                  <View style={styles.rows}>
                    {component.exports.map((entry) => (
                      <ListRow
                        key={entry.exportName}
                        title={entry.label ?? entry.exportName}
                        selected={entry.exportName === selection.storyExport}
                        trailing={entry.exportName === selection.storyExport ? check : null}
                        disclosure={false}
                        onPress={() => update({ storyExport: entry.exportName })}
                      />
                    ))}
                  </View>
                  <Label>{t('styleSystem.ui.theme', 'Theme')}</Label>
                  <SegmentedControl
                    accessibilityLabel={t('styleSystem.ui.previewTheme', 'Preview theme')}
                    options={THEME_OPTIONS}
                    value={theme}
                    onValueChange={(next) => update({ theme: next })}
                  />
                  <View style={styles.rows}>
                    <ListRow
                      title={t('styleSystem.ui.projectText', 'Project')}
                      description={
                        selection.appPath || t('styleSystem.ui.chooseAConsumingProject', 'Choose a consuming project')
                      }
                      disclosure
                      onPress={() => open('project')}
                    />
                    <ListRow
                      title={t('styleSystem.ui.chooseAnotherComponent', 'Choose another component')}
                      disclosure
                      onPress={() => open('component')}
                    />
                  </View>
                </SheetBody>
              </>
            ) : null}
            {sheet === 'component' ? (
              <>
                <SheetHeader closeLabel={t('styleSystem.ui.closeComponent', 'Close component')}>
                  <SheetTitle>{t('styleSystem.ui.component', 'Component')}</SheetTitle>
                </SheetHeader>
                <SheetBody>{componentList}</SheetBody>
                <SheetFooter>
                  {t(
                    'styleSystem.ui.catalogMatches',
                    'Showing {shown} of {count} matches ({total} in catalog){filters}',
                    {
                      shown: shownCount,
                      count: matches.length,
                      total: catalog.components.length,
                      filters: filterCount === 0 ? '' : t('styleSystem.ui.filtersOn', ', filters on'),
                    },
                  )}
                </SheetFooter>
              </>
            ) : null}
            {sheet === 'project' ? (
              <>
                <SheetHeader closeLabel={t('styleSystem.ui.closeProject', 'Close project')}>
                  <SheetTitle>{t('styleSystem.ui.renderWithProject', 'Render with project')}</SheetTitle>
                </SheetHeader>
                <SheetBody>
                  {component?.projectPath === undefined ? (
                    <SheetDescription>
                      {t(
                        'styleSystem.ui.missingProject',
                        '{component} has no project config. Choose a project that uses it.',
                        { component: component?.title ?? t('styleSystem.ui.thisComponent', 'This component') },
                      )}
                    </SheetDescription>
                  ) : null}
                  <View style={styles.rows}>
                    {catalog.projects.map((entry) => {
                      const viewport = entry.settings.viewport as { width?: number; height?: number } | undefined;
                      return (
                        <ListRow
                          key={entry.appPath}
                          title={<Mono>{entry.appPath}</Mono>}
                          description={
                            entry.error ??
                            [
                              entry.preset === undefined
                                ? undefined
                                : t('styleSystem.ui.presetLabel', '{preset} preset', { preset: entry.preset }),
                              entry.bundler ?? 'vite-react',
                              viewport?.width && viewport.height ? `${viewport.width} × ${viewport.height}` : undefined,
                            ]
                              .filter(Boolean)
                              .join(', ')
                          }
                          selected={entry.appPath === selection.appPath}
                          disabled={entry.error !== undefined}
                          trailing={entry.appPath === selection.appPath ? check : null}
                          disclosure={false}
                          onPress={() => {
                            update({ appPath: entry.appPath });
                            close();
                          }}
                        />
                      );
                    })}
                  </View>
                </SheetBody>
              </>
            ) : null}
            {sheet === 'filters' ? (
              <>
                <SheetHeader closeLabel={t('styleSystem.ui.closeFilters', 'Close filters')}>
                  <SheetTitle>{t('styleSystem.ui.filters', 'Filters')}</SheetTitle>
                  <Button variant="ghost" size="sm" onPress={() => update({ folder: '', tags: [] })}>
                    {t('styleSystem.ui.clear', 'Clear')}
                  </Button>
                </SheetHeader>
                <SheetBody>
                  <SectionLabel>{t('styleSystem.ui.folder', 'Folder')}</SectionLabel>
                  <View style={styles.rows}>
                    {[
                      { path: '', count: catalog.components.length },
                      ...storyFolders(catalog.components).map(({ path, count }) => ({ path, count })),
                    ].map((entry) => (
                      <ListRow
                        key={entry.path}
                        title={
                          entry.path === '' ? t('styleSystem.ui.allFolders', 'All folders') : <Mono>{entry.path}</Mono>
                        }
                        selected={entry.path === selection.folder}
                        disclosure={false}
                        onPress={() => update({ folder: entry.path })}
                        trailing={
                          <View style={styles.trailing}>
                            <Text style={styles.meta}>{entry.count}</Text>
                            {entry.path === selection.folder ? check : null}
                          </View>
                        }
                      />
                    ))}
                  </View>
                  <SectionLabel>{t('styleSystem.ui.tags', 'Tags')}</SectionLabel>
                  <View style={styles.chips}>
                    {[...new Set(catalog.components.flatMap((entry) => entry.tags))].sort().map((tag) => {
                      const on = selection.tags.includes(tag);
                      return (
                        <Button
                          key={tag}
                          size="sm"
                          variant={on ? 'secondary' : 'outline'}
                          accessibilityLabel={t('styleSystem.ui.tagLabel', 'Tag {tag}', { tag })}
                          accessibilityState={{ selected: on }}
                          onPress={() =>
                            update({
                              tags: on ? selection.tags.filter((entry) => entry !== tag) : [...selection.tags, tag],
                            })
                          }
                        >
                          {tag}
                        </Button>
                      );
                    })}
                  </View>
                </SheetBody>
                <SheetFooter>
                  <Button variant="primary" size="lg" onPress={close}>
                    {results.length === 1
                      ? t('styleSystem.ui.show1Component', 'Show 1 component')
                      : t('styleSystem.ui.showComponents', 'Show {count} components', { count: results.length })}
                  </Button>
                </SheetFooter>
              </>
            ) : null}
            {sheet === 'issues' ? (
              <>
                <SheetHeader closeLabel={t('styleSystem.ui.closeDiscoveryIssues', 'Close discovery issues')}>
                  <SheetTitle>
                    {issueCount === 1
                      ? t('styleSystem.ui.1DiscoveryIssue', '1 discovery issue')
                      : t('styleSystem.ui.discoveryIssueCount', '{count} discovery issues', { count: issueCount })}
                  </SheetTitle>
                </SheetHeader>
                <SheetBody>
                  <SheetDescription>
                    {catalog.truncated
                      ? t(
                          'styleSystem.ui.theCatalogLimitWasReachedAndThese',
                          'The catalog limit was reached, and these configs were skipped.',
                        )
                      : t(
                          'styleSystem.ui.theseConfigsWereSkippedEverythingElseIs',
                          'These configs were skipped. Everything else is listed.',
                        )}
                  </SheetDescription>
                  <View style={styles.rows}>
                    {catalog.diagnostics.map((entry, index) => (
                      <ListRow
                        key={`${entry.path}:${index}`}
                        leading={<Dot tone="yellow" />}
                        title={<Mono>{entry.path}</Mono>}
                        description={entry.message}
                      />
                    ))}
                  </View>
                </SheetBody>
                <SheetFooter>
                  <Button variant="outline" onPress={scanAgain}>
                    {t('styleSystem.ui.scanAgain', 'Scan again')}
                  </Button>
                </SheetFooter>
              </>
            ) : null}
          </SheetContent>
        </Sheet>
      )}
    </View>
  );
}
const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  screen: { flex: 1, backgroundColor: theme.colors.bg },
  content: { flex: 1, gap: theme.spacing(3), padding: theme.spacing(4) },
  topRow: {
    flexDirection: 'row',
    alignItems: 'stretch',
    gap: theme.spacing(2),
  },
  picker: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
    paddingHorizontal: theme.spacing(3),
    paddingVertical: theme.spacing(2),
    minHeight: MIN_TAP_TARGET,
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors.panel,
  },
  grow: { flex: 1, minWidth: 0 },
  shrink: { flexShrink: 1, minWidth: 0 },
  banner: {
    gap: theme.spacing(1),
    padding: theme.spacing(3),
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors.panel,
  },
  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: theme.spacing(2),
  },
  statusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
  },
  issue: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(1),
    minHeight: ISSUE_HEIGHT,
  },
  rows: {
    overflow: 'hidden',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.lg,
  },
  group: { gap: theme.spacing(2) },
  list: { gap: theme.spacing(3), paddingBottom: theme.spacing(4) },
  footer: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
    padding: theme.spacing(4),
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: theme.colors.border,
    backgroundColor: theme.colors.rail,
  },
  trailing: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
  },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing(2) },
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
  count: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.semibold,
  },
  bannerText: {
    color: theme.colors.text,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
  },
}));
