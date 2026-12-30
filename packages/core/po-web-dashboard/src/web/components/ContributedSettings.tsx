import {
  useT,
  type SettingsFieldContribution,
  type SettingsSectionContribution,
  type SettingsSectionGroup,
} from '@agimon-ai/po-core/web';
import {
  Badge,
  Button,
  Input,
  LockIcon,
  ModelChoice,
  RadioGroup,
  RadioGroupCard,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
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
  SettingsSection,
  SettingsSectionDescription,
  SettingsSectionHeader,
  SettingsSectionTitle,
  SettingsTitle,
  Switch,
} from '@agimon-ai/po-web-components';
import { Link, useNavigate } from '@tanstack/react-router';
import { useStore } from '@tanstack/react-store';
import { useEffect, useMemo, useState } from 'react';

import type { ProviderAuthSummary } from '../../types/auth';
import type {
  ModelTiersView,
  SettingsFileScope,
  SettingsModel,
  SettingsOrigin,
  SettingsValueView,
} from '../../types/settings';
import { classifyProvider, listProviders } from '../lib/authApi';
import { defaultHostId } from '../lib/hostIdentity';
import { providerSetupReady, providerTarget } from '../lib/providerRequests';
import { listSettingsModels, readModelTiers } from '../lib/settingsApi';
import {
  canSaveSettings,
  modelChoiceTiersFrom,
  settingsFieldDirty,
  settingsKeyOf as keyOf,
  settingsLockedReason as lockedReason,
  settingsThinkingKeyOf,
} from '../lib/settingsDraft';
import { useDashboardState } from '../stores/dashboardStateStore';
import {
  settingsDraftStore,
  settingsDraftKey,
  EMPTY_SETTINGS_DRAFT,
  loadSettingsDraft,
  setSettingsDraft,
  setSettingsModelDraft,
  saveSettingsDraft,
  discardSettingsDraft,
} from '../stores/settingsDraftStore';
import { workspaceHostLabelsStore } from '../stores/workspacesStore';
/** Optional contributed-settings view. Drafts, admission and hash-checked writes live outside this component. */

/**
 * Fields a workspace page cannot edit because the key is read from the host
 * config only. They are left out of the workspace page and reached through one
 * link to the host page instead of a column of padlocks.
 */
export function hostOnlySettingsFields(
  fields: readonly SettingsFieldContribution[],
  values: Readonly<Record<string, SettingsValueView>> | undefined,
  scope: SettingsFileScope,
): SettingsFieldContribution[] {
  if (scope !== 'repository' || values === undefined) return [];
  return fields.filter((field) => values[keyOf(field)]?.scope === 'host');
}

/** The select entry that clears a key, since unset is how the file spells "inherit". */
const INHERIT_VALUE = '__inherit__';

/**
 * Where a value came from, read from the seat the reader is in, and said as
 * quietly as it can be. A default says nothing. A value set at this scope is
 * marked by the row's jade edge, named here only for assistive tech. A value
 * from the host config or the Global layer is faint text.
 */
export function Origin({
  origin,
  scope,
  fromGlobal,
}: {
  origin: SettingsOrigin;
  scope: SettingsFileScope;
  fromGlobal?: boolean;
}) {
  const t = useT();
  // A Global value keeps `origin: 'default'`, so it is named before the default says nothing.
  if (fromGlobal === true)
    return (
      <span className="text-sm font-normal text-po-dim">
        {t('webDashboard.contributedSettings.fromGlobal', 'From Global')}
      </span>
    );
  if (origin === 'default') return null;
  if (origin === scope)
    return <span className="sr-only">{t('webDashboard.contributedSettings.setHere', ', set here')}</span>;
  if (origin === 'host')
    return (
      <span className="text-sm font-normal text-po-dim">
        {t('webDashboard.contributedSettings.fromHost', 'From host')}
      </span>
    );
  // A host page reads no repository layer, so nothing else can be named here.
  return null;
}

interface FieldRowProps {
  field: SettingsFieldContribution;
  view: SettingsValueView | undefined;
  scope: SettingsFileScope;
  models: readonly SettingsModel[];
  /** The pending edit, or undefined when the field is untouched. */
  draft: string | null | undefined;
  busy: boolean;
  onDraft: (field: SettingsFieldContribution, value: string | null | undefined) => void;
}

/** The config key: reference on a page that writes a config file, so it wraps instead of running off the edge. */
function ConfigKey({ field }: { field: SettingsFieldContribution }) {
  return <code className="min-w-0 max-w-full break-all font-mono text-sm text-po-dim">{keyOf(field)}</code>;
}

/** Origin, lock, and the unsaved/revert/reset affordances every editable field shares. */
export function FieldStatus({ field, view, scope, draft, busy, onDraft }: Omit<FieldRowProps, 'models'>) {
  const t = useT();
  const locked = lockedReason(view, scope);
  const dirty = draft !== undefined;
  return (
    <>
      {view === undefined ? null : <Origin origin={view.origin} scope={scope} fromGlobal={view.fromGlobal} />}
      {locked === undefined ? null : (
        <span
          data-testid={`settings-locked-${field.id}`}
          className="inline-flex items-center gap-1 text-sm font-normal text-po-dim"
        >
          <LockIcon aria-hidden className="size-3" />
          <span className="inline-block first-letter:uppercase">{locked}</span>
        </span>
      )}
      {dirty ? (
        <Badge tone="cyan" data-testid={`settings-dirty-${field.id}`} className="shrink-0">
          {t('webDashboard.contributedSettings.unsaved', 'Unsaved')}
        </Badge>
      ) : null}
      {dirty ? (
        <Button
          variant="ghost"
          size="xs"
          data-testid={`settings-revert-${field.id}`}
          disabled={busy}
          onClick={() => onDraft(field, undefined)}
          className="text-po-dim"
        >
          {t('webDashboard.contributedSettings.revert', 'Revert')}
        </Button>
      ) : view?.origin === scope && locked === undefined ? (
        <Button
          variant="ghost"
          size="xs"
          data-testid={`settings-clear-${field.id}`}
          disabled={busy}
          onClick={() => onDraft(field, null)}
          className="text-po-dim"
        >
          {t('webDashboard.contributedSettings.reset', 'Reset')}
        </Button>
      ) : null}
    </>
  );
}

/**
 * A closed choice drawn as radio cards, for a choice that shapes the whole
 * page. While the key is unset the card for `defaultValue` shows checked;
 * that default is never written.
 */
function CardsField({ field, view, scope, draft, busy, onDraft }: Omit<FieldRowProps, 'models'>) {
  const locked = lockedReason(view, scope);
  const value = draft === undefined ? (view?.value ?? '') : (draft ?? '');
  return (
    <div
      data-testid={`settings-field-${field.id}`}
      data-dirty={draft !== undefined}
      className="flex min-w-0 flex-col gap-2"
    >
      <RadioGroup
        aria-label={field.label}
        value={value === '' ? (field.defaultValue ?? '') : value}
        disabled={busy || locked !== undefined}
        onValueChange={(next) => onDraft(field, next)}
        className="grid grid-cols-1 gap-3 sm:grid-cols-2"
      >
        {(field.options ?? []).map((option) => (
          <RadioGroupCard
            key={option.value}
            value={option.value}
            data-testid={`settings-card-${field.id}-${option.value}`}
            className="flex flex-col gap-1.5 p-4"
          >
            <span className="text-base font-semibold text-po-hi">{option.label}</span>
            {option.detail === undefined ? null : (
              <span className="text-sm leading-relaxed text-po-dim">{option.detail}</span>
            )}
          </RadioGroupCard>
        ))}
      </RadioGroup>
      <div className="flex min-h-6 flex-wrap items-center gap-x-2 gap-y-1">
        <ConfigKey field={field} />
        <FieldStatus field={field} view={view} scope={scope} draft={draft} busy={busy} onDraft={onDraft} />
      </div>
    </div>
  );
}

/**
 * A group's sign-in state, read from the same provider list the providers
 * page keeps. An unreadable list leaves the link, which is the way to fix it.
 */
function SignInRow({
  providerId,
  groupLabel,
  remote,
  computer,
  workspaceId,
}: {
  providerId: string;
  groupLabel: string;
  remote: boolean;
  computer: string;
  workspaceId?: string;
}) {
  const t = useT();
  const [providers, setProviders] = useDashboardState<ProviderAuthSummary[] | null>('providers/list', null);
  useEffect(() => {
    // This shell's provider list says nothing about a paired computer's sign-ins.
    if (remote) return;
    void listProviders().then((result) => {
      if ('providers' in result) setProviders(result.providers);
    });
  }, [setProviders, remote]);
  if (remote)
    return (
      <SettingsRow data-testid={`settings-signin-${providerId}`}>
        <SettingsRowText>
          <SettingsRowDescription>
            {t(
              'webDashboard.contributedSettings.signInRemote',
              '{group} uses a sign-in on {computer}. Sign in from its own Providers page.',
              { group: groupLabel, computer },
            )}
          </SettingsRowDescription>
        </SettingsRowText>
      </SettingsRow>
    );
  const target = providerTarget(providerId);
  const provider = providers?.find((entry) => entry.id === target);
  const kind = classifyProvider(providers, target);
  const signedIn = provider && providerSetupReady(provider);
  const anchor = target === 'openai-codex' ? target : kind === 'model' ? 'chat-models' : undefined;
  return (
    <SettingsRow data-testid={`settings-signin-${providerId}`} className="items-start">
      <SettingsRowText className="gap-1">
        <SettingsRowTitle className="flex min-h-6 items-center">
          {provider?.name ?? t('webDashboard.contributedSettings.signInFallback', 'Sign-in')}
        </SettingsRowTitle>
        <SettingsRowDescription>
          {signedIn
            ? t('webDashboard.contributedSettings.usesSignIn', '{group} uses this sign-in.', { group: groupLabel })
            : t(
                'webDashboard.contributedSettings.usesSignInPrompt',
                '{group} uses this sign-in. Sign in whenever you are ready.',
                { group: groupLabel },
              )}
        </SettingsRowDescription>
      </SettingsRowText>
      {signedIn ? (
        <Badge tone={kind === 'po-feature' ? 'violet' : 'green'} data-testid={`settings-signed-in-${providerId}`}>
          {t('webDashboard.contributedSettings.signedIn', 'Signed in')}
        </Badge>
      ) : (
        <Button asChild variant="outline" size="sm" className="min-h-11">
          <Link
            data-testid={`settings-sign-in-${providerId}`}
            to="/settings/$section"
            params={{ section: 'providers' }}
            search={workspaceId ? { workspace: workspaceId } : undefined}
            hash={anchor}
          >
            {provider?.authenticated
              ? t('webDashboard.contributedSettings.signInAgain', 'Sign in again')
              : t('webDashboard.contributedSettings.signIn', 'Sign in')}
          </Link>
        </Button>
      )}
    </SettingsRow>
  );
}

function FieldRow({ field, view, scope, models, draft, busy, onDraft }: FieldRowProps) {
  const t = useT();
  const locked = lockedReason(view, scope);
  const dirty = draft !== undefined;
  // A cleared draft is null; an untouched field falls back to what is on disk.
  const value = draft === undefined ? (view?.value ?? '') : (draft ?? '');
  const options = useMemo(() => {
    if (field.optionsFrom !== 'models') return field.options ?? [];
    return models.map((model) => ({
      value: model.value,
      label: model.label,
      group: model.group,
    }));
  }, [field.options, field.optionsFrom, models]);
  const groups = useMemo(() => [...new Set(options.map((option) => option.group ?? ''))], [options]);
  // A select with nothing to offer is a dead control, so it degrades to text
  // rather than showing an empty menu the reader cannot get past.
  const kind = field.kind === 'select' && options.length === 0 ? 'text' : field.kind;
  // A value the catalog no longer lists is still what the config file says.
  // With no entry to match it the trigger renders empty, which reads as "unset"
  // and hides a setting the reader is actively relying on.
  const orphan =
    kind === 'select' && value !== '' && !options.some((option) => option.value === value) ? value : undefined;

  const control =
    kind === 'info' ? (
      <span className="text-sm text-po-text">{value || '-'}</span>
    ) : kind === 'toggle' ? (
      <Switch
        data-testid={`settings-toggle-${field.id}`}
        aria-label={field.label}
        checked={value === 'true'}
        disabled={busy || locked !== undefined}
        onCheckedChange={(checked) => onDraft(field, String(checked))}
      />
    ) : kind === 'select' ? (
      <Select
        value={value === '' ? INHERIT_VALUE : value}
        disabled={busy || locked !== undefined}
        onValueChange={(next) => onDraft(field, next === INHERIT_VALUE ? null : next)}
      >
        <SelectTrigger
          data-testid={`settings-select-${field.id}`}
          aria-label={field.label}
          className="w-full text-sm sm:w-64"
        >
          <SelectValue placeholder={field.placeholder ?? t('webDashboard.contributedSettings.inherit', 'Inherit')} />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={INHERIT_VALUE}>
            {field.placeholder ?? t('webDashboard.contributedSettings.inherit', 'Inherit')}
          </SelectItem>
          {orphan === undefined ? null : (
            <SelectItem value={orphan}>
              {t('webDashboard.contributedSettings.notInCatalog', '{value} · not in catalog', { value: orphan })}
            </SelectItem>
          )}
          {groups.map((group) => (
            <SelectGroup key={group}>
              {group === '' ? null : <SelectLabel>{group}</SelectLabel>}
              {options
                .filter((option) => (option.group ?? '') === group)
                .map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
            </SelectGroup>
          ))}
        </SelectContent>
      </Select>
    ) : (
      <Input
        data-testid={`settings-input-${field.id}`}
        aria-label={field.label}
        value={value}
        type={kind === 'number' ? 'number' : 'text'}
        spellCheck={false}
        disabled={busy || locked !== undefined}
        placeholder={field.placeholder ?? t('webDashboard.contributedSettings.inherit', 'Inherit')}
        // A blank field means "inherit": the parser rejects an empty value, so
        // clearing the key is how the file spells it.
        onChange={(event) => onDraft(field, event.target.value === '' ? null : event.target.value)}
        className="w-full text-sm sm:w-64"
      />
    );

  return (
    <SettingsRow
      data-testid={`settings-field-${field.id}`}
      data-dirty={dirty}
      changed={kind !== 'info' && view?.origin === scope}
      className="items-start"
    >
      <SettingsRowText className="gap-1">
        <SettingsRowTitle className="flex min-h-6 flex-wrap items-center gap-x-2 gap-y-1">
          {/* `first-letter` needs a block box, and the title is a flex row here. */}
          <span className="inline-block min-w-0 first-letter:uppercase">{field.label}</span>
          {kind === 'info' ? null : (
            <FieldStatus field={field} view={view} scope={scope} draft={draft} busy={busy} onDraft={onDraft} />
          )}
        </SettingsRowTitle>
        {field.detail === undefined ? null : <SettingsRowDescription>{field.detail}</SettingsRowDescription>}
        <ConfigKey field={field} />
      </SettingsRowText>
      {control}
    </SettingsRow>
  );
}

interface ModelFieldRowProps extends Omit<FieldRowProps, 'models'> {
  models: readonly SettingsModel[];
  tiers: ModelTiersView | undefined;
  /** The thinking key's value and pending edit, when the field saves one. */
  thinkingView: SettingsValueView | undefined;
  thinkingDraft: string | null | undefined;
  onModelDraft: (field: SettingsFieldContribution, choice: { model: string | null; thinking: string | null }) => void;
}

/**
 * A model setting drawn as the shared Model choice control: a tier name or a
 * custom model and thinking, both keys landing in the page's one save.
 */
function ModelFieldRow({
  field,
  view,
  scope,
  models,
  tiers,
  draft,
  thinkingView,
  thinkingDraft,
  busy,
  onDraft,
  onModelDraft,
}: ModelFieldRowProps) {
  const navigate = useNavigate();
  const locked = lockedReason(view, scope);
  const value = draft === undefined ? (view?.value ?? '') : (draft ?? '');
  const thinking = thinkingDraft === undefined ? (thinkingView?.value ?? '') : (thinkingDraft ?? '');
  const summaries = useMemo(() => modelChoiceTiersFrom(tiers), [tiers]);
  return (
    <SettingsRow
      data-testid={`settings-field-${field.id}`}
      data-dirty={draft !== undefined || thinkingDraft !== undefined}
      changed={view?.origin === scope}
      className="items-start"
    >
      <SettingsRowText className="gap-1">
        <SettingsRowTitle className="flex min-h-6 flex-wrap items-center gap-x-2 gap-y-1">
          <span className="inline-block min-w-0 first-letter:uppercase">{field.label}</span>
          <FieldStatus field={field} view={view} scope={scope} draft={draft} busy={busy} onDraft={onDraft} />
        </SettingsRowTitle>
        {field.detail === undefined ? null : <SettingsRowDescription>{field.detail}</SettingsRowDescription>}
        <ConfigKey field={field} />
      </SettingsRowText>
      <ModelChoice
        testId={`settings-model-${field.id}`}
        label={field.label}
        value={value === '' ? undefined : value}
        thinking={thinking === '' ? undefined : thinking}
        tiers={summaries}
        models={models}
        defaultTier={field.defaultTier}
        inheritLabel={field.inheritLabel}
        hasThinking={field.thinkingKeyPath !== undefined}
        overridden={value !== ''}
        disabled={busy || locked !== undefined}
        onChange={(choice) => onModelDraft(field, choice)}
        onReset={() => onDraft(field, null)}
        onEditTiers={() => void navigate({ to: '/settings/$section', params: { section: 'providers' } })}
        className="w-full sm:w-auto"
      />
    </SettingsRow>
  );
}

interface FieldsProps extends Omit<FieldRowProps, 'field' | 'view' | 'draft'> {
  fields: readonly SettingsFieldContribution[];
  values: Readonly<Record<string, SettingsValueView>> | undefined;
  drafts: Readonly<Record<string, string | null>>;
  /** The group whose sign-in row leads the card, when it names one. */
  group?: SettingsSectionGroup;
  remote: boolean;
  computer: string;
  workspaceId?: string;
  tiers: ModelTiersView | undefined;
  onModelDraft: ModelFieldRowProps['onModelDraft'];
}

/** Card fields stand on their own; every other field shares one card, led by any sign-in row. */
function Fields({
  fields,
  values,
  drafts,
  group,
  remote,
  computer,
  workspaceId,
  tiers,
  onModelDraft,
  ...rest
}: FieldsProps) {
  const props = (field: SettingsFieldContribution) => ({
    field,
    view: values?.[keyOf(field)],
    draft: keyOf(field) in drafts ? drafts[keyOf(field)] : undefined,
    scope: rest.scope,
    busy: rest.busy,
    onDraft: rest.onDraft,
  });
  const cards = fields.filter((field) => field.presentation === 'cards' && field.kind === 'select');
  const rows = fields.filter((field) => !cards.includes(field));
  const signIn = group?.signInProvider;
  return (
    <>
      {cards.map((field) => (
        <CardsField key={field.id} {...props(field)} />
      ))}
      {rows.length === 0 && signIn === undefined ? null : (
        <SettingsCard>
          {signIn === undefined || group === undefined ? null : (
            <SignInRow
              providerId={signIn}
              groupLabel={group.label}
              remote={remote}
              computer={computer}
              workspaceId={workspaceId}
            />
          )}
          {rows.map((field) => {
            if (field.kind !== 'model') return <FieldRow key={field.id} {...props(field)} models={rest.models} />;
            const thinkingKey = settingsThinkingKeyOf(field);
            return (
              <ModelFieldRow
                key={field.id}
                {...props(field)}
                models={rest.models}
                tiers={tiers}
                thinkingView={thinkingKey === undefined ? undefined : values?.[thinkingKey]}
                thinkingDraft={thinkingKey !== undefined && thinkingKey in drafts ? drafts[thinkingKey] : undefined}
                onModelDraft={onModelDraft}
              />
            );
          })}
        </SettingsCard>
      )}
    </>
  );
}

interface ContributedSettingsProps {
  section: SettingsSectionContribution;
  /** Which config file edits land in; the workspace the page sits in decides it. */
  scope: SettingsFileScope;
  /** The repository whose config is being edited; empty at host scope. */
  repoRoot?: string;
  workspaceId?: string;
  /** A paired computer whose config this edits; unset is this shell's own host. */
  hostId?: string;
  /** The caller supplies the page title when rendering this as a subsection. */
  embedded?: boolean;
}

export function ContributedSettings({
  section,
  scope,
  repoRoot = '',
  workspaceId,
  hostId,
  embedded = false,
}: ContributedSettingsProps) {
  const t = useT();
  const { label, detail } = section.translateCopy?.(t) ?? section;
  const [models, setModels] = useState<readonly SettingsModel[]>([]);
  const target = useMemo(
    () => ({ section, scope, repoRoot, workspaceId, hostId }),
    [section, scope, repoRoot, workspaceId, hostId],
  );
  const key = settingsDraftKey(target);
  const { config, drafts, error, note, busy } = useStore(
    settingsDraftStore,
    (state) => state[key] ?? EMPTY_SETTINGS_DRAFT,
  );
  const hostLabels = useStore(workspaceHostLabelsStore);
  const wantsModels = section.fields.some((field) => field.optionsFrom === 'models' || field.kind === 'model');
  const wantsTiers = section.fields.some((field) => field.kind === 'model');
  const [tiers, setTiers] = useState<ModelTiersView | undefined>(undefined);
  const dirtyFields = section.fields.filter((field) => settingsFieldDirty(field, drafts));
  useEffect(() => {
    if (wantsModels) void listSettingsModels(hostId).then(setModels);
  }, [wantsModels, hostId]);
  useEffect(() => {
    // Tiers are this shell's host settings; a paired computer's tiers are its own, so its rows show no live model.
    if (wantsTiers && hostId === undefined)
      void readModelTiers().then((result) => {
        if (result.ok) setTiers(result.tiers);
      });
  }, [wantsTiers, hostId]);
  useEffect(() => {
    void loadSettingsDraft(target);
  }, [target]);
  const setDraft = (field: SettingsFieldContribution, value: string | null | undefined): void =>
    setSettingsDraft(target, field, value);
  const save = (): Promise<boolean> => saveSettingsDraft(target);
  const discard = (): void => discardSettingsDraft(target);
  const hostOnly = hostOnlySettingsFields(section.fields, config?.values, scope);
  const fields = section.fields.filter((field) => !hostOnly.includes(field));
  const groups = (section.groups ?? []).filter((group) => fields.some((field) => field.group === group.id));
  // A field naming no group, or one the section does not declare, still has to be editable.
  const loose = fields.filter(
    (field) => field.group === undefined || !groups.some((group) => group.id === field.group),
  );
  const computer =
    hostId === undefined
      ? (hostLabels[defaultHostId() ?? ''] ?? t('webDashboard.contributedSettings.thisComputer', 'this computer'))
      : (hostLabels[hostId] ?? hostId);
  const fieldsProps = {
    values: config?.values,
    drafts,
    scope,
    models,
    busy,
    onDraft: setDraft,
    onModelDraft: (field: SettingsFieldContribution, choice: { model: string | null; thinking: string | null }) =>
      setSettingsModelDraft(target, field, choice),
    tiers,
    remote: hostId !== undefined,
    computer,
    workspaceId,
  };
  const Frame = embedded ? SettingsSection : SettingsPage;
  return (
    <Frame data-testid={`settings-contributed-${section.id}`}>
      <SettingsHeader>
        {embedded ? (
          <SettingsSectionTitle>
            {t('webDashboard.settings.notifications.sessionAlerts', 'Session alerts')}
          </SettingsSectionTitle>
        ) : (
          <SettingsTitle>{label}</SettingsTitle>
        )}
        {detail ? <SettingsDescription>{detail}</SettingsDescription> : null}
        {scope === 'repository' && repoRoot === '' ? (
          <SettingsNote data-testid="settings-no-repositories">
            {t('webDashboard.contributedSettings.pickRepository', 'Pick a repository above to edit its config.')}
          </SettingsNote>
        ) : null}
      </SettingsHeader>

      {error === '' ? null : (
        <SettingsCard>
          <SettingsRow>
            <SettingsRowText role="alert">
              <SettingsRowTitle>
                {t('webDashboard.contributedSettings.errorTitle', "Po couldn't load or save these settings")}
              </SettingsRowTitle>
              <SettingsRowDescription data-testid="settings-error" className="text-po-red">
                {error}
              </SettingsRowDescription>
            </SettingsRowText>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void loadSettingsDraft(target)}>
              {t('webDashboard.contributedSettings.reload', 'Reload configuration')}
            </Button>
          </SettingsRow>
        </SettingsCard>
      )}

      {/* Groups sit at the page's own rhythm; the trailing card and the actions stay together. */}
      {groups.map((group) => (
        <SettingsSection key={group.id} data-testid={`settings-group-${group.id}`}>
          <SettingsSectionHeader>
            <SettingsSectionTitle>{group.label}</SettingsSectionTitle>
            {group.detail === undefined ? null : (
              <SettingsSectionDescription>{group.detail}</SettingsSectionDescription>
            )}
          </SettingsSectionHeader>
          <Fields {...fieldsProps} group={group} fields={fields.filter((field) => field.group === group.id)} />
        </SettingsSection>
      ))}

      <div className="flex min-w-0 flex-col gap-4">
        <Fields {...fieldsProps} fields={loose} />

        <SettingsActions>
          {/* Primary only when there is something to save, so the button reads as
            the next step instead of sitting lit with nothing to commit. */}
          <Button
            variant={dirtyFields.length > 0 ? 'primary' : 'outline'}
            size="sm"
            data-testid="settings-save"
            loading={busy}
            disabled={busy || !canSaveSettings({ dirty: dirtyFields.length, scope, repoRoot })}
            onClick={() => void save()}
          >
            {t('webDashboard.common.save', 'Save')}
          </Button>
          {dirtyFields.length === 0 ? null : (
            <Button variant="ghost" size="sm" data-testid="settings-discard" disabled={busy} onClick={discard}>
              {t('webDashboard.common.discard', 'Discard')}
            </Button>
          )}
          <SettingsNote data-testid="settings-save-note">
            {dirtyFields.length > 0
              ? scope === 'host'
                ? t('webDashboard.contributedSettings.unsavedHost', '{count} unsaved. Saves to the host config.', {
                    count: dirtyFields.length,
                  })
                : t(
                    'webDashboard.contributedSettings.unsavedRepository',
                    '{count} unsaved. Saves to this repository.',
                    {
                      count: dirtyFields.length,
                    },
                  )
              : note}
          </SettingsNote>
        </SettingsActions>
        {hostOnly.length === 0 ? null : (
          <SettingsNote data-testid="settings-host-only-link">
            <Link
              to="/settings/$section"
              params={{ section: section.id }}
              className="text-po-dim underline-offset-4 hover:text-po-text hover:underline"
            >
              {t('webDashboard.contributedSettings.editOnHost', 'Edit on {computer}', { computer })}
            </Link>
          </SettingsNote>
        )}
      </div>
    </Frame>
  );
}
