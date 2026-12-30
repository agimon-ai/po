import { t, useT } from '@agimon-ai/po-core/web';
import type { TransientTab, WebPluginSlotProps } from '@agimon-ai/po-core/web';
import {
  ArrowLeftIcon,
  Button,
  cn,
  Dot,
  EmptyState,
  LoadingState,
  RefreshIcon,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Spinner,
} from '@agimon-ai/po-web-components';
import { useEffect, useMemo, useState, useRef } from 'react';

import type { StyleSystemCatalogView } from '../../../../../types/styleSystemCatalog';
import { storyThumbnail, styleSystemCatalog } from '../_lib/previewApi';
import {
  authorSourceActionSlot,
  browserSelection,
  componentDetail,
  pickerIndex,
  pickerResults,
  thumbnailQueue,
  componentKeywords,
  forgetBrowserSelection,
  rememberBrowserSelection,
  type BrowserSelection,
} from '../_lib/styleSystemBrowser';
import { Combobox } from './Combobox';
import { ComponentPicker, PickerImage } from './ComponentPicker';
import { ShowDetails } from './ShowDetails';
import { StoryPreviewPanel } from './StoryPreviewPanel';

interface StyleSystemBrowserProps extends WebPluginSlotProps {
  initialCatalog?: StyleSystemCatalogView;
}

function Thumbnail({
  entry,
  sessionId,
  queue,
  theme,
}: {
  entry: ReturnType<typeof pickerIndex>['rows'][number]['primary'];
  sessionId: string | null;
  queue: ReturnType<typeof thumbnailQueue>;
  theme: string;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const [src, setSrc] = useState<string>();
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    setSrc(undefined);
    setLoading(false);
    const node = ref.current;
    const appPath = entry.projectPath;
    const exportName = (entry.exports.find((e) => e.exportName === 'Playground') ?? entry.exports[0])?.exportName;
    if (!node || !sessionId || !appPath || !exportName || typeof IntersectionObserver === 'undefined') return;
    let cancel: (() => void) | undefined;
    let url: string | undefined;
    let done = false;
    const observer = new IntersectionObserver(
      (records) => {
        if (done) return;
        if (!records.at(-1)?.isIntersecting) {
          cancel?.();
          cancel = undefined;
          setLoading(false);
          return;
        }
        if (cancel) return;
        setLoading(true);
        const finish = () => {
          done = true;
          observer.disconnect();
          setLoading(false);
        };
        cancel = queue(async (signal) => {
          const blob = await storyThumbnail(
            sessionId,
            { storyPath: entry.storyPath, appPath, exportName, ...(theme ? { theme } : {}) },
            signal,
          );
          if (signal.aborted) return;
          if (blob) {
            url = URL.createObjectURL(blob);
            setSrc(url);
          }
          finish();
        }, finish);
      },
      { rootMargin: '80px' },
    );
    observer.observe(node);
    return () => {
      done = true;
      observer.disconnect();
      cancel?.();
      if (url) URL.revokeObjectURL(url);
    };
  }, [entry, queue, sessionId, theme]);
  return (
    <span ref={ref} className="grid size-full place-items-center">
      <PickerImage src={src} loading={loading} onError={() => setSrc(undefined)} />
    </span>
  );
}

/** Po's touch target: 44px for fingers, 32px under a mouse. */
const target = 'min-h-11 [@media(pointer:fine)]:min-h-8';
const iconTarget = 'min-h-11 min-w-11 [@media(pointer:fine)]:min-h-8 [@media(pointer:fine)]:min-w-8';
const components = (count: number): string =>
  count === 1
    ? t('styleSystem.ui.1Component', '1 component')
    : t('styleSystem.ui.componentCount', '{count} components', { count });

export function styleSystemTab(): TransientTab {
  return {
    id: 'style-system',
    get label() {
      return t('styleSystem.ui.styleSystem', 'Style system');
    },
    panel: StyleSystemBrowser,
    onClose: forgetBrowserSelection,
  };
}
/**
 * Browse and preview a workspace's stories. Marking and feedback live in Author, which has hover,
 * marks and Send; the tab hands a story to it with one button instead of keeping a second flow.
 */
export function StyleSystemBrowser(props: StyleSystemBrowserProps) {
  const t = useT();
  const { sessionId } = props;
  const [selection, setSelection] = useState(() => browserSelection(sessionId));
  const [catalog, setCatalog] = useState<StyleSystemCatalogView | undefined>(props.initialCatalog);
  const [error, setError] = useState('');
  const [detail, setDetail] = useState('');
  const [loading, setLoading] = useState(props.initialCatalog === undefined);
  const [revision, setRevision] = useState(0);
  const [issuesOpen, setIssuesOpen] = useState(false);
  const [notice, setNotice] = useState<{ text: string; failed: boolean }>();
  const queue = useMemo(() => thumbnailQueue(), []);
  // A rescan keeps the cards on screen; only another session's catalog is wrong to show.
  const [catalogSession, setCatalogSession] = useState(sessionId);
  if (catalogSession !== sessionId) {
    setCatalogSession(sessionId);
    setCatalog(undefined);
  }

  useEffect(() => {
    setSelection(browserSelection(sessionId));
  }, [sessionId]);
  useEffect(() => {
    if (props.initialCatalog !== undefined && revision === 0) return;
    if (sessionId === null) {
      setLoading(false);
      setCatalog(undefined);
      return;
    }
    let current = true;
    setLoading(true);
    setError('');
    setDetail('');
    void styleSystemCatalog(sessionId, { refresh: revision > 0 })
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
        setDetail(reason instanceof Error ? reason.message : '');
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [sessionId, revision, props.initialCatalog]);
  // A confirmation fades so it never goes stale; a failure stays until the next action replaces it.
  useEffect(() => {
    if (notice === undefined || notice.failed) return;
    const timer = setTimeout(() => setNotice(undefined), 3000);
    return () => clearTimeout(timer);
  }, [notice]);

  const update = (patch: Partial<BrowserSelection>): void => {
    const next = { ...selection, ...patch };
    rememberBrowserSelection(sessionId, next);
    setSelection(next);
  };
  const index = useMemo(() => pickerIndex(catalog?.components ?? [], t('styleSystem.ui.other', 'Other')), [catalog, t]);
  const scope = index.scopes.find((s) => s.id === selection.subsystemId);
  const landing = pickerResults(index, { ...selection, subsystemId: scope?.id ?? '' });
  const results = landing.flatMap((row) => row.stories);
  const component = catalog?.components.find((entry) => entry.storyPath === selection.storyPath);
  const project = catalog?.projects.find((entry) => entry.appPath === selection.appPath);
  const snapshot = project?.bundler !== undefined && project.bundler !== 'vite-react';
  const theme = selection.theme ?? '';
  const action = sessionId !== null ? props.slotData?.(authorSourceActionSlot)?.[0]?.data : undefined;

  const chooseComponent = (storyPath: string): void => {
    const chosen = catalog?.components.find((entry) => entry.storyPath === storyPath);
    if (chosen === undefined) return;
    const preferred = chosen.exports.find((entry) => entry.exportName === 'Playground') ?? chosen.exports[0];
    setNotice(undefined);
    update({ storyPath, appPath: chosen.projectPath ?? '', storyExport: preferred?.exportName ?? '' });
  };

  const openInAuthor =
    action === undefined || sessionId === null || component === undefined
      ? undefined
      : () =>
          props.openTransientTab(
            action.createTab({
              sessionId,
              path: component.storyPath,
              preview:
                project === undefined || selection.storyExport === ''
                  ? undefined
                  : { appPath: project.appPath, storyExport: selection.storyExport, snapshot },
            }),
          );
  // The folder name alone, unless two projects share it.
  const projectLabel = (appPath: string): string => {
    const base = appPath.split('/').at(-1) ?? appPath;
    const shared = (catalog?.projects ?? []).filter((entry) => entry.appPath.split('/').at(-1) === base).length > 1;
    return shared ? appPath.split('/').slice(-2).join('/') : base;
  };
  const rescan = (): void => {
    setNotice(undefined);
    setRevision((value) => value + 1);
  };
  const clearFilters = (): void => {
    update({ subsystemId: '', query: '', folder: '', tags: [] });
  };
  const copyStoryPath = (path: string): void => {
    // Inside then(), so an insecure origin without navigator.clipboard lands on the same notice as a refusal.
    void Promise.resolve()
      .then(() => navigator.clipboard.writeText(path))
      .then(
        () => setNotice({ text: t('styleSystem.ui.storyPathCopied', 'Story path copied.'), failed: false }),
        () =>
          setNotice({
            text: t('styleSystem.ui.copyFailedThePathIsInThe', 'Copy failed. The path is in the component picker.'),
            failed: true,
          }),
      );
  };

  const issueCount = catalog === undefined ? 0 : catalog.diagnostics.length;
  const issues =
    catalog === undefined || (issueCount === 0 && !catalog.truncated) ? null : (
      <Button
        size="xs"
        variant="ghost"
        className={cn('shrink-0', target)}
        aria-expanded={issuesOpen}
        onClick={() => setIssuesOpen((open) => !open)}
      >
        <Dot tone="yellow" />
        {issueCount === 1
          ? t('styleSystem.ui.1DiscoveryIssue', '1 discovery issue')
          : t('styleSystem.ui.discoveryIssueCount', '{count} discovery issues', { count: issueCount })}
        {catalog.truncated ? t('styleSystem.ui.catalogLimitReached', ', catalog limit reached') : ''}
      </Button>
    );
  const issueList =
    catalog === undefined || !issuesOpen || (!issueCount && !catalog.truncated) ? null : (
      <ul className="mx-4 my-2 grid max-h-40 gap-1 overflow-y-auto rounded border border-po-border bg-po-panel px-3 py-2 text-sm">
        {catalog.truncated && <li>{t('styleSystem.ui.limitReached', 'Catalog limit reached')}</li>}
        {catalog.diagnostics.map((entry, index) => (
          <li key={`${entry.path}:${index}`} className="flex min-w-0 flex-wrap gap-x-2">
            <span className="break-all font-mono text-po-text">{entry.path}</span>
            <span className="text-po-dim">{entry.message}</span>
          </li>
        ))}
      </ul>
    );
  const selects =
    catalog === undefined || component === undefined ? null : (
      <>
        <Select value={selection.storyExport || undefined} onValueChange={(storyExport) => update({ storyExport })}>
          <SelectTrigger
            aria-label={t('styleSystem.ui.storyExport', 'Story export')}
            className={cn('w-36 min-w-0', target)}
          >
            <SelectValue placeholder={t('styleSystem.ui.chooseAnExport', 'Choose an export')} />
          </SelectTrigger>
          <SelectContent>
            {component.exports.map((entry) => (
              <SelectItem key={entry.exportName} value={entry.exportName}>
                {entry.label ?? entry.exportName}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={selection.appPath || undefined} onValueChange={(appPath) => update({ appPath })}>
          <SelectTrigger
            aria-label={t('styleSystem.ui.renderingProject', 'Rendering project')}
            title={selection.appPath}
            className={cn('w-44 min-w-0', target)}
          >
            <SelectValue placeholder={t('styleSystem.ui.chooseAProject', 'Choose a project')} />
          </SelectTrigger>
          <SelectContent>
            {catalog.projects.map((entry) => (
              <SelectItem
                key={entry.appPath}
                value={entry.appPath}
                disabled={entry.error !== undefined}
                title={entry.appPath}
              >
                {projectLabel(entry.appPath)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </>
    );
  // Without Author the panel keeps its own whole-preview feedback form, so the tab still works alone.
  const footer =
    openInAuthor === undefined ? undefined : (
      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-po-border px-4 py-2">
        <span className="min-w-0 flex-1 truncate text-sm text-po-dim">
          {t('styleSystem.ui.markItUpAndSendFeedbackIn', 'Mark it up and send feedback in Author.')}
        </span>
        <Button size="sm" variant="primary" className={target} onClick={openInAuthor}>
          {t('styleSystem.ui.authorThisStory', 'Author this story')}
        </Button>
      </div>
    );
  const previewMounted =
    component !== undefined && project !== undefined && project.error === undefined && selection.storyExport !== '';

  return (
    <section
      aria-label={t('styleSystem.ui.styleSystemBrowser', 'Style system browser')}
      className="flex min-h-0 min-w-0 flex-1 flex-col bg-po-bg font-sans text-sm text-po-text"
    >
      <h1 className="sr-only">{t('styleSystem.ui.styleSystem', 'Style system')}</h1>
      {component !== undefined && (
        <>
          <header className="flex flex-wrap items-center gap-2 border-b border-po-border px-4 py-2">
            <Button
              size="sm"
              variant="ghost"
              className={target}
              onClick={() => {
                setNotice(undefined);
                update({ storyPath: '', appPath: '', storyExport: '' });
              }}
            >
              <ArrowLeftIcon className="size-4" />
              {t('styleSystem.ui.allComponents', 'All components')}
            </Button>
            <Combobox
              label={t('styleSystem.ui.component', 'Component')}
              placeholder={t('styleSystem.ui.searchComponentCount', 'Search {components}', {
                components: components(results.length),
              })}
              className="min-w-48 flex-1"
              options={results.map((entry) => ({
                value: entry.storyPath,
                label:
                  entry.title + (entry.platform === 'native' ? ' · Native' : entry.platform === 'web' ? ' · Web' : ''),
                detail: componentDetail(entry),
                keywords: componentKeywords(entry),
              }))}
              selected={[selection.storyPath]}
              onSelect={chooseComponent}
            />
            {issues}
            {/* With a story open the preview row has its own Refresh, so rescanning moves to More. */}
            {previewMounted ? null : (
              <Button
                size="icon-md"
                variant="ghost"
                className={cn('ml-auto', iconTarget)}
                aria-label={t('styleSystem.ui.scanForComponentsAgain', 'Scan for components again')}
                title={t('styleSystem.ui.scanForComponentsAgain', 'Scan for components again')}
                disabled={loading || sessionId === null}
                onClick={rescan}
              >
                <RefreshIcon className={cn('size-4', loading && 'motion-safe:animate-spin')} />
              </Button>
            )}
          </header>
          {issueList}
        </>
      )}
      {sessionId === null ? (
        <p className="p-4 text-sm text-po-dim">
          {t('styleSystem.ui.selectASessionToBrowseItsStyle', 'Select a session to browse its style systems.')}
        </p>
      ) : null}
      {error === '' ? null : catalog === undefined ? (
        <EmptyState
          size="page"
          tone="error"
          title={error}
          action={{ label: t('styleSystem.ui.tryAgain', 'Try again'), onAction: rescan }}
        >
          <ShowDetails detail={detail} />
        </EmptyState>
      ) : (
        <div
          role="alert"
          className="m-4 flex flex-wrap items-center gap-3 rounded border border-po-red/40 bg-po-red/5 p-3 text-sm"
        >
          <strong className="min-w-0 flex-1 break-words font-medium text-po-text">{error}</strong>
          <Button size="sm" variant="outline" className={target} disabled={loading} onClick={rescan}>
            {t('styleSystem.ui.tryAgain', 'Try again')}
          </Button>
          <ShowDetails detail={detail} className="basis-full" />
        </div>
      )}
      {loading && catalog === undefined ? (
        <LoadingState size="page" label={t('styleSystem.ui.discoveringStyleSystems', 'Discovering style systems')} />
      ) : null}
      {catalog === undefined ? null : previewMounted ? (
        <StoryPreviewPanel
          key={`${sessionId}:${selection.appPath}:${selection.storyPath}:${selection.storyExport}`}
          {...props}
          seed={{
            appPath: selection.appPath,
            storyPath: selection.storyPath,
            storyExport: selection.storyExport,
            snapshot,
            theme,
            source: { path: selection.storyPath, hasUnsavedChanges: false },
          }}
          chrome={{
            toolbarStart: selects,
            moreActions: [
              {
                label: t('styleSystem.ui.copyStoryPath', 'Copy story path'),
                onSelect: () => copyStoryPath(component.storyPath),
              },
              { label: t('styleSystem.ui.scanForComponentsAgain', 'Scan for components again'), onSelect: rescan },
            ],
            statusEnd: (
              <>
                {loading ? (
                  <Spinner label={t('styleSystem.ui.discoveringStyleSystems', 'Discovering style systems')} />
                ) : null}
                {notice === undefined ? null : (
                  <output
                    aria-live="polite"
                    className={cn(
                      'max-w-64 shrink-0 truncate text-sm',
                      notice.failed ? 'text-po-red' : 'text-po-green',
                    )}
                    title={notice.text}
                  >
                    {notice.text}
                  </output>
                )}
              </>
            ),
            footer,
            onThemeChange: (next) => update({ theme: next }),
          }}
        />
      ) : component !== undefined ? (
        <div
          aria-label={t('styleSystem.ui.selectedComponent', 'Selected component')}
          className="flex min-h-0 flex-1 flex-col"
        >
          <div className="flex flex-wrap items-center gap-2 border-b border-po-border px-4 py-2">
            {selects}
            {openInAuthor === undefined ? null : (
              <Button size="sm" variant="outline" className={cn('ml-auto', target)} onClick={openInAuthor}>
                {t('styleSystem.ui.authorThisStory', 'Author this story')}
              </Button>
            )}
          </div>
          {component.projectPath === undefined && selection.appPath === '' ? (
            <EmptyState
              title={t('styleSystem.ui.chooseAProjectToRenderIt', 'Choose a project to render it')}
              description={t(
                'styleSystem.ui.thisComponentHasNoProjectConfigChoose',
                'This component has no project config. Choose a consuming project to render it.',
              )}
            />
          ) : null}
        </div>
      ) : catalog.components.length === 0 ? (
        <>
          {' '}
          {issues}
          {issueList}
          <EmptyState
            title={t('styleSystem.ui.noStoriesFound', 'No stories found')}
            description={t(
              'styleSystem.ui.addAStoriesTsxFileNextTo',
              'Add a *.stories.tsx file next to a component, then scan again.',
            )}
          >
            <Button size="sm" variant="outline" className={target} disabled={loading} onClick={rescan}>
              {t('styleSystem.ui.scanAgain', 'Scan again')}
            </Button>
          </EmptyState>
        </>
      ) : (
        <ComponentPicker
          scopes={index.scopes}
          scope={scope?.id ?? ''}
          query={selection.query ?? ''}
          total={index.rows.length}
          select={(subsystemId) => update({ subsystemId })}
          search={(query) => update({ query })}
          choose={chooseComponent}
          clear={clearFilters}
          diagnosticsOpen={issuesOpen}
          issues={issueCount > 0 || catalog.truncated}
          toggleDiagnostics={() => setIssuesOpen((open) => !open)}
          details={issueList}
          rescan={rescan}
          refreshing={loading || sessionId === null}
          rows={landing.map(({ primary, stories, name, scope: group }) => ({
            id: primary.storyPath,
            name,
            group: group.label,
            platform: stories
              .map((s) => (s.platform === 'native' ? 'Native' : s.platform === 'web' ? 'Web' : ''))
              .filter(Boolean)
              .join(' · '),
            thumbnail: (
              <Thumbnail
                key={JSON.stringify([sessionId, theme, revision])}
                queue={queue}
                sessionId={props.initialCatalog ? null : sessionId}
                entry={primary}
                theme={theme}
              />
            ),
          }))}
        />
      )}
    </section>
  );
}
