import { useT } from '@agimon-ai/po-core/web';
import {
  Badge,
  Button,
  CheckIcon,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  SettingsActions,
  SettingsCard,
  SettingsDescription,
  SettingsHeader,
  SettingsNote,
  SettingsPage,
  SettingsRow,
  SettingsRowDescription,
  SettingsRowText,
  SettingsRowTitle,
  SettingsTitle,
} from '@agimon-ai/po-web-components';
import type { ReactNode } from 'react';
import { useCallback, useEffect } from 'react';

import type {
  RepositoryCatalogOption,
  RepositorySelectionChanges,
  RepositorySettingsView,
  SettingsOrigin,
  SettingsRepository,
} from '../../../types/settings';
import { readRepositorySettings, writeRepositorySelection } from '../../lib/settingsApi';
import { useDashboardState } from '../../stores/dashboardStateStore';
import { sessionsStore } from '../../stores/sessionsStore';
import { refreshSessionFacts } from '../../stores/sessionStore';
import { RepositoryInstructions } from './RepositoryInstructions';
import { RunInContainerSection } from './RunInContainerSection';

/** Repository selection controls shared with package-owned management panels. */
export type RepositoryAxis = keyof RepositorySelectionChanges;
const ALL_AXES: readonly RepositoryAxis[] = ['preset', 'domains', 'profile'];

/** The drafts without the given axes: what another page showing the same repository still holds. */
function withoutAxes(drafts: RepositorySelectionChanges, axes: readonly RepositoryAxis[]): RepositorySelectionChanges {
  const next = { ...drafts };
  for (const axis of axes) delete next[axis];
  return next;
}

/** The body of a page drawn inside another page: the same column, without a second header. */
function EmbeddedPage({ children, ...props }: { children: ReactNode; 'data-testid'?: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-6" {...props}>
      {children}
    </div>
  );
}
const INHERIT_VALUE = '__inherit__';

function optionDetail(
  t: ReturnType<typeof useT>,
  options: readonly RepositoryCatalogOption[],
  name: string | undefined,
): string {
  if (name === undefined) return '';
  const option = options.find((candidate) => candidate.name === name);
  if (option === undefined)
    return t(
      'webDashboard.settings.repository.notInCatalog',
      "Configured value '{name}' is not in the effective catalog.",
      { name },
    );
  return (
    option.description ??
    (option.layers
      ? t('webDashboard.settings.repository.layers', 'Layers: {layers}.', {
          layers: option.layers.join(', ') || t('webDashboard.settings.repository.layersNone', 'none'),
        })
      : '')
  );
}

/**
 * The title line, description and per-axis undo shared by every axis row.
 *
 * Origin is quiet on purpose: a catalog default says nothing, a value from the
 * host config says so in faint text, and a value set here is marked by the
 * row's jade edge (named for assistive tech) and offers Reset.
 */
function AxisText({
  label,
  dirty,
  origin,
  busy,
  children,
  onRevert,
  onClear,
}: {
  label: string;
  dirty: boolean;
  origin: SettingsOrigin;
  busy: boolean;
  children: ReactNode;
  onRevert: () => void;
  onClear: () => void;
}) {
  const t = useT();
  return (
    <SettingsRowText className="gap-1">
      <SettingsRowTitle className="flex min-h-6 flex-wrap items-center gap-x-2 gap-y-1">
        {label}
        {origin === 'repository' ? (
          <span className="sr-only">{t('webDashboard.settings.repository.setHere', ', set for this repository')}</span>
        ) : null}
        {origin === 'host' ? (
          <span className="text-sm font-normal text-po-dim">
            {t('webDashboard.settings.repository.fromHost', 'From host')}
          </span>
        ) : null}
        {dirty ? <Badge tone="cyan">{t('webDashboard.settings.repository.unsaved', 'Unsaved')}</Badge> : null}
        {dirty ? (
          <Button variant="ghost" size="xs" disabled={busy} onClick={onRevert} className="text-po-dim">
            {t('webDashboard.settings.repository.revert', 'Revert')}
          </Button>
        ) : origin === 'repository' ? (
          <Button variant="ghost" size="xs" disabled={busy} onClick={onClear} className="text-po-dim">
            {t('webDashboard.settings.repository.reset', 'Reset')}
          </Button>
        ) : null}
      </SettingsRowTitle>
      <SettingsRowDescription>{children}</SettingsRowDescription>
    </SettingsRowText>
  );
}

function hasDraft<K extends keyof RepositorySelectionChanges>(drafts: RepositorySelectionChanges, key: K): boolean {
  return Object.hasOwn(drafts, key);
}

interface SingleAxisProps {
  id: 'preset' | 'profile';
  label: string;
  detail: string;
  options: readonly RepositoryCatalogOption[];
  effective: string | undefined;
  repositoryValue: string | undefined;
  origin: SettingsOrigin;
  draft: string | null | undefined;
  dirty: boolean;
  busy: boolean;
  onChange: (value: string | null) => void;
  onRevert: () => void;
}

function SingleAxis({
  id,
  label,
  detail,
  options,
  effective,
  repositoryValue,
  origin,
  draft,
  dirty,
  busy,
  onChange,
  onRevert,
}: SingleAxisProps) {
  const t = useT();
  const value = dirty ? draft : repositoryValue;
  const selected = value === null || value === undefined ? INHERIT_VALUE : value;
  const inherited =
    effective === undefined
      ? t('webDashboard.settings.repository.inheritNone', 'Inherit (none)')
      : t('webDashboard.settings.repository.inherit', 'Inherit ({value})', { value: effective });
  const shown = value === null || value === undefined ? effective : value;
  return (
    <SettingsRow
      data-testid={`repository-axis-${id}`}
      data-dirty={dirty}
      changed={origin === 'repository'}
      className="items-start"
    >
      <AxisText
        label={label}
        dirty={dirty}
        origin={origin}
        busy={busy}
        onRevert={onRevert}
        onClear={() => onChange(null)}
      >
        {optionDetail(t, options, shown) || detail}
      </AxisText>
      <Select value={selected} disabled={busy} onValueChange={(next) => onChange(next === INHERIT_VALUE ? null : next)}>
        <SelectTrigger data-testid={`repository-select-${id}`} aria-label={label} className="w-full text-sm sm:w-64">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={INHERIT_VALUE}>{inherited}</SelectItem>
          {options.map((option) => (
            <SelectItem key={option.name} value={option.name}>
              {option.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </SettingsRow>
  );
}

interface DomainsAxisProps {
  view: RepositorySettingsView;
  draft: readonly string[] | null | undefined;
  dirty: boolean;
  busy: boolean;
  onChange: (value: readonly string[] | null) => void;
  onRevert: () => void;
}

function DomainsAxis({ view, draft, dirty, busy, onChange, onRevert }: DomainsAxisProps) {
  const t = useT();
  const axis = view.selection.domains;
  const inherited = axis.effective ?? [];
  const selected = dirty ? (draft ?? inherited) : (axis.repository ?? inherited);
  const selectedNames = new Set(selected);
  const toggled = (name: string): readonly string[] =>
    selectedNames.has(name) ? selected.filter((entry) => entry !== name) : [...selected, name];

  return (
    <SettingsRow
      data-testid="repository-axis-domains"
      data-dirty={dirty}
      changed={axis.origin === 'repository'}
      className="items-start"
    >
      <AxisText
        label={t('webDashboard.settings.repository.domains', 'Domains')}
        dirty={dirty}
        origin={axis.origin}
        busy={busy}
        onRevert={onRevert}
        onClear={() => onChange(null)}
      >
        {t(
          'webDashboard.settings.repository.domainsDetail',
          'The plugin sets a new session in this repository loads. Pick any number.',
        )}
      </AxisText>
      <div
        role="group"
        aria-label={t('webDashboard.settings.repository.domains', 'Domains')}
        className="flex basis-full flex-wrap items-center gap-2"
      >
        {view.catalogs.domains.map((domain) => {
          const active = selectedNames.has(domain.name);
          return (
            <Button
              key={domain.name}
              variant="ghost"
              size="sm"
              data-testid={`repository-domain-${domain.name}`}
              data-active={active}
              aria-pressed={active}
              disabled={busy}
              title={domain.description}
              onClick={() => onChange(toggled(domain.name))}
              className={
                active
                  ? 'gap-1.5 rounded-full border border-po-green/50 bg-po-green/10 pl-2 pr-3 font-medium text-po-green hover:bg-po-green/15 hover:text-po-green'
                  : 'rounded-full border border-po-border-soft px-3 text-po-dim hover:border-po-border hover:text-po-hi'
              }
            >
              {active ? <CheckIcon aria-hidden className="size-3.5" /> : null}
              {domain.name}
            </Button>
          );
        })}
        {view.catalogs.domains.length === 0 ? (
          <span className="text-sm text-po-dim">
            {t('webDashboard.settings.repository.noDomains', 'No domains are configured.')}
          </span>
        ) : null}
      </div>
    </SettingsRow>
  );
}

export function RepositorySettings({
  repository,
  containerSection,
  isSignedInWorkerOrigin = false,
  axes = ALL_AXES,
  embedded = false,
}: {
  repository: SettingsRepository | null;
  isSignedInWorkerOrigin?: boolean;
  /** Story seam: replaces the connected Run in container section with a View fed fixture props. */
  containerSection?: ReactNode;
  /** The defaults this copy edits. Another page (Extensions) shows the rest; drafts are shared per repository. */
  axes?: readonly RepositoryAxis[];
  /** Drawn inside another page: no header, and no container or instructions sections. */
  embedded?: boolean;
}) {
  const t = useT();
  const repositoryId = repository?.id ?? '';
  const key = JSON.stringify(['repository', repositoryId]);
  const [view, setView, viewState] = useDashboardState<RepositorySettingsView | undefined>(`${key}/view`, undefined);
  const [allDrafts, setDrafts] = useDashboardState<RepositorySelectionChanges>(`${key}/drafts`, {});
  const [busy, setBusy, busyState] = useDashboardState(`${key}/busy`, false);
  const [error, setError] = useDashboardState(`${key}/error`, '');
  const [note, setNote] = useDashboardState(`${key}/note`, '');
  const hidden = ALL_AXES.filter((axis) => !axes.includes(axis));
  const drafts = hidden.length === 0 ? allDrafts : withoutAxes(allDrafts, hidden);
  const dirty = Object.keys(drafts).length;

  const reload = useCallback(async (): Promise<void> => {
    if (repositoryId === '') {
      setView(undefined);
      return;
    }
    if (busyState.state) return;
    const previous = viewState.state;
    const result = await readRepositorySettings(repositoryId);
    if (busyState.state || viewState.state !== previous) return;
    if (result.ok) {
      setView(result.settings);
      setError('');
      return;
    }
    setView(undefined);
    setError(result.error);
  }, [repositoryId, busyState, viewState, setView, setError]);

  useEffect(() => {
    // eslint-disable-next-line react/set-state-in-effect -- reads the repository settings over HTTP; the state is the response.
    void reload();
  }, [reload]);

  const change = useCallback(
    <K extends keyof RepositorySelectionChanges>(key: K, value: RepositorySelectionChanges[K]) => {
      setNote('');
      setDrafts((current) => ({ ...current, [key]: value }));
    },
    [setNote, setDrafts],
  );

  const revert = useCallback(
    (key: keyof RepositorySelectionChanges) => {
      setDrafts((current) => {
        const next = { ...current };
        delete next[key];
        return next;
      });
    },
    [setDrafts],
  );

  const save = useCallback(async (): Promise<void> => {
    if (busyState.state || view === undefined || dirty === 0) return;
    setBusy(true);
    setError('');
    const result = await writeRepositorySelection({
      repositoryId: view.repository.id,
      expectedHash: view.hash,
      changes: drafts,
    });
    setBusy(false);
    if (!result.ok) {
      setError(result.error);
      await reload();
      return;
    }
    setView(result.settings);
    setDrafts((current) => (hidden.length > 0 ? withoutAxes(current, axes) : current === drafts ? {} : current));
    setNote(
      isSignedInWorkerOrigin
        ? t('webDashboard.settings.repository.cloudSaved', 'Saved. New sessions use these defaults.')
        : t('webDashboard.settings.repository.saved', 'Saved. Run po sync, and the next session starts with these.'),
    );
    for (const sessionId of Object.keys(sessionsStore.state.byId)) refreshSessionFacts(sessionId);
  }, [
    busyState,
    dirty,
    drafts,
    hidden.length,
    axes,
    reload,
    view,
    setBusy,
    setError,
    setView,
    setDrafts,
    setNote,
    t,
    isSignedInWorkerOrigin,
  ]);

  const presetDirty = hasDraft(drafts, 'preset');
  const domainDirty = hasDraft(drafts, 'domains');
  const profileDirty = hasDraft(drafts, 'profile');

  const Page = embedded ? EmbeddedPage : SettingsPage;
  return (
    <Page data-testid={embedded ? 'repository-settings-embedded' : 'repository-settings'}>
      {embedded ? null : (
        <SettingsHeader>
          <SettingsTitle>{t('webDashboard.settings.repository.title', 'Defaults')}</SettingsTitle>
          <SettingsDescription>
            {t(
              'webDashboard.settings.repository.description',
              'What a new session in this repository starts with. Sessions already open keep what they have.',
            )}
          </SettingsDescription>
        </SettingsHeader>
      )}

      {repository === null ? (
        <SettingsCard>
          <SettingsRow data-testid="repository-settings-empty">
            <SettingsRowText>
              <SettingsRowTitle>{t('webDashboard.settings.repository.empty', 'No repository yet')}</SettingsRowTitle>
              <SettingsRowDescription>
                {isSignedInWorkerOrigin ? (
                  t(
                    'webDashboard.settings.repository.cloudEmpty',
                    'Create or open a workspace to set its defaults here.',
                  )
                ) : (
                  <>
                    {' '}
                    {t('webDashboard.settings.repository.emptyStart', 'Open a session inside a Git or')}{' '}
                    <code className="font-mono">.po</code>{' '}
                    {t('webDashboard.settings.repository.emptyEnd', 'repository to set its defaults here.')}
                  </>
                )}
              </SettingsRowDescription>
            </SettingsRowText>
          </SettingsRow>
        </SettingsCard>
      ) : null}

      {error === '' ? null : (
        <p data-testid="repository-settings-error" role="alert" className="text-sm leading-relaxed text-po-red">
          {error}
        </p>
      )}

      {view === undefined ? null : (
        <div className="flex min-w-0 flex-col gap-4">
          <SettingsCard>
            {axes.includes('preset') ? (
              <SingleAxis
                id="preset"
                label={t('webDashboard.settings.repository.preset', 'Preset')}
                detail={t(
                  'webDashboard.settings.repository.presetDetail',
                  'The extensions and package layers a session is built from.',
                )}
                options={view.catalogs.presets}
                effective={view.selection.preset.effective}
                repositoryValue={view.selection.preset.repository}
                origin={view.selection.preset.origin}
                draft={presetDirty ? drafts.preset : undefined}
                dirty={presetDirty}
                busy={busy}
                onChange={(value) => change('preset', value)}
                onRevert={() => revert('preset')}
              />
            ) : null}
            {axes.includes('domains') ? (
              <DomainsAxis
                view={view}
                draft={domainDirty ? drafts.domains : undefined}
                dirty={domainDirty}
                busy={busy}
                onChange={(value) => change('domains', value)}
                onRevert={() => revert('domains')}
              />
            ) : null}
            {axes.includes('profile') ? (
              <SingleAxis
                id="profile"
                label={t('webDashboard.settings.repository.profile', 'Profile')}
                detail={t(
                  'webDashboard.settings.repository.profileDetail',
                  'The persona a new session in this repository starts with.',
                )}
                options={view.catalogs.profiles}
                effective={view.selection.profile.effective}
                repositoryValue={view.selection.profile.repository}
                origin={view.selection.profile.origin}
                draft={profileDirty ? drafts.profile : undefined}
                dirty={profileDirty}
                busy={busy}
                onChange={(value) => change('profile', value)}
                onRevert={() => revert('profile')}
              />
            ) : null}
          </SettingsCard>
          <SettingsActions>
            <Button
              variant={dirty > 0 ? 'primary' : 'outline'}
              size="sm"
              data-testid="repository-settings-save"
              loading={busy}
              disabled={busy || dirty === 0}
              onClick={() => void save()}
            >
              {t('webDashboard.settings.repository.save', 'Save defaults')}
            </Button>
            {dirty === 0 ? null : (
              <Button
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() => setDrafts((current) => withoutAxes(current, axes))}
              >
                {t('webDashboard.settings.repository.discard', 'Discard')}
              </Button>
            )}
            <SettingsNote>
              {dirty === 0
                ? note
                : dirty === 1
                  ? t('webDashboard.settings.repository.unsavedOne', '{count} unsaved change.', { count: dirty })
                  : t('webDashboard.settings.repository.unsavedMany', '{count} unsaved changes.', { count: dirty })}
            </SettingsNote>
          </SettingsActions>
        </div>
      )}

      {embedded || repository === null ? null : (containerSection ?? <RunInContainerSection repository={repository} />)}
      {embedded || repository === null ? null : <RepositoryInstructions workspaceId={repository.id} />}
    </Page>
  );
}
