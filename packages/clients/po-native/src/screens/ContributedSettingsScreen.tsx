import { t } from '@agimon-ai/po-core/native';
import type {
  SettingsFieldContribution,
  SettingsSectionContribution,
  SettingsSectionGroup,
} from '@agimon-ai/po-core/web';
import { Button, Dot, ModelChoice, type SelectOption } from '@agimon-ai/po-native-components';
import {
  canSaveSettings,
  defaultHostId,
  modelChoiceDrafts,
  plannedSettingsWrites,
  qualifyHostId,
  settingsFieldDirty,
  settingsFieldKeys,
  settingsKeyOf,
  settingsLockedReason,
  settingsThinkingKeyOf,
  splitHostId,
  subscribeWebPluginRegistry,
  webPluginRegistryForHost,
  type InstalledSettingsSection,
} from '@agimon-ai/po-web-dashboard/core';
import type {
  ModelTiersView,
  ProviderAuthSummary,
  SettingsConfigView,
  SettingsModel,
  SettingsFileScope,
  SettingsValueView,
} from '@agimon-ai/po-web-dashboard/types';
import { useFocusEffect } from '@react-navigation/native';
import { Fragment, type ReactNode, useCallback, useEffect, useState } from 'react';

import {
  listProviders,
  listSettingsModels,
  readModelTiers,
  readSettingsConfig,
  writeSettingsValues,
} from '../services/settingsApi';
import {
  CardOption,
  FieldRow,
  LockedBadge,
  Mono,
  Note,
  OriginBadge,
  SaveBar,
  SelectRow,
  StateRow,
  SwitchRow,
} from './SettingsFields';
import { Group, Row, SectionPage, sentenceCase } from './SettingsScreen';

/*
 * Any plugin's settings section, drawn from its groups and fields: the phone's ContributedSettings.
 * The same rules as the web page: a field is editable only at a scope its key is read from, a
 * cleared field removes the key, and one Save writes every edit atomically against the read hash.
 */

/** The same owner/id catalog identity as the web host, using only the native locale runtime. */
export function settingsContributionCopy(
  contribution: {
    pluginId: string;
    id: string;
    label: string;
    detail: string;
    translateCopy?: SettingsSectionContribution['translateCopy'];
  },
  surface: 'settingsSections' | 'settingsPanels',
): { label: string; detail: string } {
  if (contribution.translateCopy) return contribution.translateCopy(t);
  const owner = splitHostId(contribution.pluginId)?.localId ?? contribution.pluginId;
  const prefix = `plugin.${owner}.${surface}.${contribution.id}`;
  return { label: t(`${prefix}.label`, contribution.label), detail: t(`${prefix}.detail`, contribution.detail) };
}

/**
 * Where a field's value came from; silence means the built-in default. A Global value arrives as the default
 * origin marked fromGlobal, so that mark is read before the default is.
 */
export function originOf(
  view: SettingsValueView | undefined,
  scope: SettingsFileScope,
  dirty: boolean,
): 'unsaved' | 'set-here' | 'from-global' | 'from-host' | undefined {
  if (dirty) return 'unsaved';
  if (view?.fromGlobal === true) return 'from-global';
  if (view === undefined || view.origin === 'default') return undefined;
  if (scope === 'repository') return view.origin === 'repository' ? 'set-here' : 'from-host';
  return undefined;
}

/** The label an option shows for a value, or the value itself for free text and orphans. */
function labelOf(field: SettingsFieldContribution, value: string): string {
  return field.options?.find((option) => option.value === value)?.label ?? value;
}

/** The section's one-line value on the Settings list: the first value someone set, or that it uses defaults. */
export function sectionSummary(
  section: SettingsSectionContribution,
  values: Readonly<Record<string, SettingsValueView>> | undefined,
): string | undefined {
  if (values === undefined) return undefined;
  const set = section.fields.find((field) => {
    const view = values[settingsKeyOf(field)];
    return (
      field.kind !== 'info' &&
      view !== undefined &&
      (view.fromGlobal === true || view.origin !== 'default') &&
      view.value !== undefined
    );
  });
  if (set === undefined) return t('native.contributedSettings.usesDefaults', 'Uses the defaults');
  const view = values[settingsKeyOf(set)];
  const line = `${sentenceCase(set.label)}: ${labelOf(set, view?.value ?? '')}`;
  return view?.fromGlobal === true
    ? t('native.contributedSettings.summaryFromGlobal', '{value} · From Global', { value: line })
    : line;
}

export interface ContributedSettingsScreenProps {
  section: SettingsSectionContribution;
  scope: SettingsFileScope;
  /** The repository path a workspace page writes to; empty at host scope. */
  repoRoot: string;
  config?: SettingsConfigView;
  /** Pending edits by dotted key; null clears the key. */
  drafts: Readonly<Record<string, string | null>>;
  models: readonly SettingsModel[];
  providers?: readonly ProviderAuthSummary[];
  busy: boolean;
  error?: string;
  onDraft: (field: SettingsFieldContribution, value: string | null | undefined) => void;
  /** Live tiers for Model choice rows; absent when the host could not answer. */
  tiers?: ModelTiersView;
  /** One Model choice edit: the model key and its thinking key together. */
  onModelDraft?: (field: SettingsFieldContribution, choice: { model: string | null; thinking: string | null }) => void;
  /** Opens the computer's Model tiers settings. */
  onOpenTiers?: () => void;
  onSave: () => void;
  onDiscard: () => void;
  onReload: () => void;
  onOpenProviders?: () => void;
  /** Opens this section on the computer, where host-only fields hidden from a workspace page are edited. */
  onOpenHost?: () => void;
  /** The computer the host-only link names; defaults to this computer. */
  computerName?: string;
}

function SignInRow({
  providerId,
  providers,
  last,
  onOpenProviders,
}: {
  providerId: string;
  providers?: readonly ProviderAuthSummary[];
  last: boolean;
  onOpenProviders?: () => void;
}) {
  const provider = providers?.find((entry) => entry.id === providerId);
  const signedIn = provider?.authenticated !== undefined;

  return (
    <Row
      title={provider?.name ?? providerId}
      description={
        providers === undefined
          ? t('native.contributedSettings.signInUnknown', 'Sign-in status is unavailable.')
          : signedIn
            ? t('native.contributedSettings.signedIn', 'Signed in')
            : t('native.contributedSettings.notSignedIn', 'Not signed in. Sign in from Providers.')
      }
      leading={<Dot tone={signedIn ? 'green' : 'muted'} />}
      last={last}
    >
      {!signedIn && onOpenProviders ? (
        <Button variant="outline" onPress={onOpenProviders}>
          {t('native.contributedSettings.signInAction', 'Sign in')}
        </Button>
      ) : null}
    </Row>
  );
}

function canReset(field: SettingsFieldContribution, props: ContributedSettingsScreenProps): boolean {
  const key = settingsKeyOf(field);
  const view = props.config?.values[key];
  return (
    view !== undefined &&
    settingsLockedReason(view, props.scope) === undefined &&
    (key in props.drafts ? props.drafts[key] !== null : view.origin === props.scope)
  );
}

function ResetValue({ field, props }: { field: SettingsFieldContribution; props: ContributedSettingsScreenProps }) {
  return (
    <Button variant="ghost" size="sm" disabled={props.busy} onPress={() => props.onDraft(field, null)}>
      {props.scope === 'repository'
        ? t('native.contributedSettings.inheritHost', 'Use the computer value')
        : t('native.contributedSettings.useDefault', 'Use the default')}
    </Button>
  );
}

function FieldControl({
  field,
  props,
  last,
}: {
  field: SettingsFieldContribution;
  props: ContributedSettingsScreenProps;
  last: boolean;
}) {
  const key = settingsKeyOf(field);
  const view = props.config?.values[key];
  const dirty = key in props.drafts;
  const draft = props.drafts[key];
  const value = dirty ? (draft ?? '') : (view?.value ?? '');
  const locked = settingsLockedReason(view, props.scope);
  const disabled = props.busy || locked !== undefined || props.config === undefined;
  const origin = originOf(view, props.scope, dirty);
  const badge =
    locked !== undefined ? (
      <LockedBadge reason={sentenceCase(locked)} />
    ) : origin ? (
      <OriginBadge kind={origin} {...(props.computerName ? { computer: props.computerName } : {})} />
    ) : undefined;
  const title = sentenceCase(field.label);

  if (field.kind === 'info') return <Row title={title} description={value || '-'} last={last} />;
  if (field.kind === 'model') {
    const thinkingKey = settingsThinkingKeyOf(field);
    const thinking =
      thinkingKey === undefined
        ? ''
        : thinkingKey in props.drafts
          ? (props.drafts[thinkingKey] ?? '')
          : (props.config?.values[thinkingKey]?.value ?? '');
    return (
      <Row
        title={title}
        description={
          badge || canReset(field, props) ? (
            <>
              {badge}
              {canReset(field, props) ? <ResetValue field={field} props={props} /> : null}
            </>
          ) : undefined
        }
        last={last}
      >
        <ModelChoice
          testID={`settings-model-${field.id}`}
          label={title}
          value={value === '' ? undefined : value}
          thinking={thinking === '' ? undefined : thinking}
          {...(props.tiers ? { tiers: props.tiers } : {})}
          models={props.models}
          {...(field.defaultTier ? { defaultTier: field.defaultTier } : {})}
          {...(field.inheritLabel ? { inheritLabel: field.inheritLabel } : {})}
          hasThinking={field.thinkingKeyPath !== undefined}
          overridden={value !== ''}
          onReset={() => props.onDraft(field, null)}
          disabled={disabled}
          onChange={(choice) => props.onModelDraft?.(field, choice)}
          {...((props.onOpenTiers ?? props.onOpenProviders)
            ? { onEditTiers: props.onOpenTiers ?? props.onOpenProviders }
            : {})}
        />
      </Row>
    );
  }
  if (field.kind === 'toggle') {
    return (
      <SwitchRow
        title={title}
        {...(field.detail ? { description: field.detail } : {})}
        value={value === 'true'}
        onValueChange={(next) => props.onDraft(field, String(next))}
        disabled={disabled}
        badge={
          <>
            {badge}
            {canReset(field, props) ? <ResetValue field={field} props={props} /> : null}
          </>
        }
        last={last}
      />
    );
  }
  const options: SelectOption[] =
    field.optionsFrom === 'models'
      ? props.models.map((model) => ({ value: model.value, label: model.label, group: model.group }))
      : (field.options ?? []).map((option) => ({ ...option }));
  if (field.kind === 'select' && options.length > 0) {
    // A value the catalog no longer lists is still what the file says, so it stays choosable.
    if (value !== '' && !options.some((option) => option.value === value))
      options.unshift({
        value,
        label: t('native.contributedSettings.notInCatalog', '{value} · not in catalog', { value }),
      });
    return (
      <SelectRow
        title={title}
        {...(value === '' ? {} : { value })}
        placeholder={field.placeholder ?? t('native.contributedSettings.default', 'Default')}
        options={options}
        onValueChange={(next) => props.onDraft(field, next)}
        {...(value === ''
          ? {}
          : {
              clearLabel: t('native.contributedSettings.useDefault', 'Use the default'),
              onClear: () => props.onDraft(field, null),
            })}
        badge={badge}
        disabled={disabled}
        last={last}
      />
    );
  }
  return (
    <FieldRow
      title={title}
      {...(field.detail ? { detail: field.detail } : {})}
      value={value}
      placeholder={field.placeholder ?? t('native.contributedSettings.default', 'Default')}
      // A blank field means "use the default": clearing the key is how the file spells it.
      onChangeText={(next) => props.onDraft(field, next === '' ? null : next)}
      numeric={field.kind === 'number'}
      badge={badge}
      disabled={disabled}
      last={last}
    />
  );
}

/** One group: card choices first, then the sign-in row and the remaining fields, in one card. */
function FieldGroup({
  group,
  fields,
  props,
}: {
  group?: SettingsSectionGroup;
  fields: readonly SettingsFieldContribution[];
  props: ContributedSettingsScreenProps;
}) {
  if (fields.length === 0 && group?.signInProvider === undefined) return null;
  const cards = fields.filter((field) => field.presentation === 'cards' && field.kind === 'select');
  const rows = fields.filter((field) => !cards.includes(field));
  const items: ReactNode[] = [];
  const total =
    cards.reduce((sum, field) => sum + (field.options?.length ?? 0) + (canReset(field, props) ? 1 : 0), 0) +
    rows.length;
  let index = 0;
  const lastAt = total + (group?.signInProvider ? 1 : 0) - 1;
  for (const field of cards) {
    const key = settingsKeyOf(field);
    const dirty = key in props.drafts;
    const current = dirty ? (props.drafts[key] ?? '') : (props.config?.values[key]?.value ?? '');
    const chosen = current === '' ? (field.defaultValue ?? '') : current;
    const locked = settingsLockedReason(props.config?.values[key], props.scope);
    for (const option of field.options ?? []) {
      items.push(
        <CardOption
          key={`${field.id}:${option.value}`}
          title={option.label}
          {...(option.detail ? { detail: option.detail } : {})}
          selected={chosen === option.value}
          disabled={props.busy || locked !== undefined || props.config === undefined}
          onPress={() => props.onDraft(field, option.value)}
          last={index++ === lastAt}
        />,
      );
    }
    if (canReset(field, props)) {
      items.push(
        <Row key={`${field.id}:reset`} title={sentenceCase(field.label)} last={index++ === lastAt}>
          <ResetValue field={field} props={props} />
        </Row>,
      );
    }
  }
  if (group?.signInProvider) {
    items.push(
      <SignInRow
        key="sign-in"
        providerId={group.signInProvider}
        onOpenProviders={props.onOpenProviders}
        {...(props.providers ? { providers: props.providers } : {})}
        last={index++ === lastAt}
      />,
    );
  }
  for (const field of rows)
    items.push(<FieldControl key={field.id} field={field} props={props} last={index++ === lastAt} />);
  return (
    <Group
      label={group ? sentenceCase(group.label) : t('native.pluginDetail.settings', 'Settings')}
      {...(group?.detail ? { hint: group.detail } : {})}
    >
      {items}
    </Group>
  );
}

export function ContributedSettingsScreen(props: ContributedSettingsScreenProps) {
  const { section, scope, repoRoot, drafts, busy, error } = props;
  // A workspace page leaves host-only fields to the computer's page, linked once below.
  const hostOnly =
    scope === 'repository'
      ? section.fields.filter((field) => props.config?.values[settingsKeyOf(field)]?.scope === 'host')
      : [];
  const fields = section.fields.filter((field) => !hostOnly.includes(field));
  const groups = (section.groups ?? []).filter((group) => fields.some((field) => field.group === group.id));
  const loose = fields.filter(
    (field) => field.group === undefined || !groups.some((group) => group.id === field.group),
  );
  const dirty = section.fields.filter((field) => settingsFieldDirty(field, drafts)).length;
  return (
    <SectionPage
      lede={sentenceCase(section.translateCopy?.(t).detail ?? section.detail)}
      footer={
        canSaveSettings({ dirty, scope, repoRoot }) ? (
          <SaveBar count={dirty} busy={busy} onSave={props.onSave} onDiscard={props.onDiscard} />
        ) : undefined
      }
    >
      {error ? (
        <Group label={t('native.contributedSettings.notSaved', 'Not saved')}>
          <StateRow
            title={t('native.contributedSettings.loadFailed', "Po couldn't load or save these settings")}
            description={error}
            onRetry={props.onReload}
          />
        </Group>
      ) : null}
      {groups.map((group) => (
        <Fragment key={group.id}>
          <FieldGroup group={group} fields={fields.filter((field) => field.group === group.id)} props={props} />
        </Fragment>
      ))}
      <FieldGroup fields={loose} props={props} />
      {scope === 'repository' && repoRoot !== '' ? (
        <Note>
          {/* no-untranslated-jsx: ignore - Filesystem path, preserve the repository root */}
          {t('native.appearance.savedTo', 'Saved to')} <Mono>{`${repoRoot}/.po/config.yaml`}</Mono>
        </Note>
      ) : null}
      {hostOnly.length > 0 && props.onOpenHost ? (
        <Button variant="link" size="sm" testID="settings-host-only-link" onPress={props.onOpenHost}>
          {t('native.contributedSettings.editOnHost', 'Edit on {computer}', {
            computer: props.computerName ?? t('native.contributedSettings.thisComputer', 'this computer'),
          })}
        </Button>
      ) : null}
    </SectionPage>
  );
}

/** The sections plugins contribute at one scope, from the named computer's registry; re-read on install. */
export function useSettingsSections(
  scope: 'host' | 'workspace',
  hostId?: string,
  workspaceId?: string,
): readonly InstalledSettingsSection[] {
  const [, setVersion] = useState(0);
  useEffect(() => subscribeWebPluginRegistry(() => setVersion((value) => value + 1)), []);
  if (scope === 'workspace' && workspaceId === undefined) return [];
  const sections = webPluginRegistryForHost(hostId).pluginSettingsSections(
    scope,
    workspaceId === undefined || hostId === undefined ? workspaceId : qualifyHostId(hostId, workspaceId),
  );
  return sections.map((section) => ({
    ...section,
    ...(hostId === undefined || hostId === defaultHostId()
      ? {}
      : { pluginId: qualifyHostId(hostId, section.pluginId) }),
    ...settingsContributionCopy(section, 'settingsSections'),
  }));
}

type Model = Omit<ContributedSettingsScreenProps, 'section' | 'scope' | 'repoRoot' | 'onOpenProviders'>;

/** Loads one section at one scope and keeps its drafts until saved or discarded. */
export function useContributedSettings(
  section: SettingsSectionContribution,
  workspace?: { workspaceId: string; repoRoot: string },
  hostId?: string,
): Model {
  const [config, setConfig] = useState<SettingsConfigView>();
  const [drafts, setDrafts] = useState<Record<string, string | null>>({});
  const [models, setModels] = useState<readonly SettingsModel[]>([]);
  const [tiers, setTiers] = useState<ModelTiersView>();
  const [providers, setProviders] = useState<readonly ProviderAuthSummary[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const workspaceId = workspace?.workspaceId;
  const repoRoot = workspace?.repoRoot ?? '';

  const reload = useCallback(async () => {
    setError(undefined);
    const read = await readSettingsConfig(
      section.fields.flatMap(settingsFieldKeys),
      workspaceId === undefined ? undefined : { workspaceId, repoRoot },
      hostId,
    );
    if ('config' in read) setConfig(read.config);
    else setError(read.error);
  }, [section, workspaceId, repoRoot, hostId]);

  useEffect(() => {
    void reload();
    if (section.fields.some((field) => field.optionsFrom === 'models' || field.kind === 'model'))
      void listSettingsModels(hostId).then(setModels);
    if (section.fields.some((field) => field.kind === 'model'))
      void readModelTiers(hostId).then((read) => {
        if ('tiers' in read) setTiers(read.tiers);
      });
  }, [reload, section, hostId]);

  const hasSignIn = section.groups?.some(({ signInProvider }) => signInProvider !== undefined);
  useFocusEffect(
    useCallback(() => {
      if (!hasSignIn) return;
      let active = true;
      void listProviders(hostId).then((listed) => {
        if (active) setProviders('providers' in listed ? listed.providers : undefined);
      });
      return () => {
        active = false;
      };
    }, [hasSignIn, hostId]),
  );

  const scope: SettingsFileScope = workspaceId === undefined ? 'host' : 'repository';
  const save = async () => {
    if (config === undefined) return;
    const edits = plannedSettingsWrites({
      fields: section.fields,
      drafts,
      scope,
      repoRoot,
      startingHash: config.hashes[scope],
    });
    if (edits.length === 0) return;
    setBusy(true);
    setError(undefined);
    const written = await writeSettingsValues(
      {
        repoRoot,
        scope,
        edits: edits.map(({ keyPath, value }) => ({ keyPath, value })),
        expectedHash: config.hashes[scope],
      },
      workspaceId,
      hostId,
    );
    setBusy(false);
    if ('config' in written) {
      // The write answers with the keys it touched; re-read so every field shows its new origin.
      setDrafts({});
      await reload();
    } else setError(written.error);
  };

  return {
    ...(config ? { config } : {}),
    drafts,
    models,
    ...(tiers ? { tiers } : {}),
    ...(providers ? { providers } : {}),
    busy,
    ...(error ? { error } : {}),
    onDraft: (field, value) =>
      setDrafts((current) => {
        // A model field's thinking key moves with it: revert drops both, reset clears both.
        if (field.kind === 'model' && (value === undefined || value === null))
          return modelChoiceDrafts(field, current, value);
        const next = { ...current };
        if (value === undefined) delete next[settingsKeyOf(field)];
        else next[settingsKeyOf(field)] = value;
        return next;
      }),
    onModelDraft: (field, choice) => setDrafts((current) => modelChoiceDrafts(field, current, choice)),
    onSave: () => void save(),
    onDiscard: () => {
      setDrafts({});
      setError(undefined);
    },
    onReload: () => void reload(),
  };
}
