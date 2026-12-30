import { useT } from '@agimon-ai/po-core/web';
import {
  ArrowLeftIcon,
  Badge,
  type BadgeTone,
  Button,
  ChevronRightIcon,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  SettingsCard,
  SettingsRow,
  SettingsRowDescription,
  SettingsRowText,
  SettingsRowTitle,
  SettingsSection,
  SettingsSectionDescription,
  SettingsSectionHeader,
  SettingsSectionTitle,
  Switch,
  TrashIcon,
} from '@agimon-ai/po-web-components';

import {
  isSpaceEligibleTemplate,
  type ScaffoldRemoveOutcome,
  type ScaffoldSetLayer,
  type ScaffoldSetOrigin,
  type ScaffoldSetScope,
  type ScaffoldSetView,
  type ScaffoldTemplate,
  type ScaffoldTemplateRemovalOutcome,
} from '../../../../types/scaffold';

/** A removal the host prepared: what happens to the id once this set or layer is gone. */
export interface ScaffoldRemovalView {
  id: string;
  /** Explicit storage scope when removing a specific source layer. */
  scope?: ScaffoldSetScope;
  outcome: ScaffoldRemoveOutcome;
  /** Where the set that stays comes from. */
  activeAfter?: ScaffoldSetOrigin | null;
  /** Per-template outcomes when removing a set or extending overlay. */
  templateOutcomes?: readonly ScaffoldTemplateRemovalOutcome[];
  /** True when an earlier confirmation was refused because the set, or what replaces it, changed. */
  changed?: boolean;
}

export interface ScaffoldLibraryViewProps {
  /** Where this page's toggles and removals land. */
  scope: ScaffoldSetScope;
  /** What the host level is: this computer locally, the org on a hosted service. */
  host?: 'computer' | 'org';
  /** True when the signed-in person has their own level, so list switches change only their sessions. */
  personal?: boolean;
  /** Undefined while the first list is loading. */
  sets?: readonly ScaffoldSetView[];
  /** A load or change that failed, in plain words. */
  error?: string;
  /** The set whose details are open; undefined shows the list. */
  selected?: string;
  /** The set whose change is in flight. */
  busy?: string;
  /** The set a refused change belongs to; its row shows the error. */
  errorAt?: string;
  /** The list could not be read: the error offers Retry and no empty state is shown. */
  loadFailed?: boolean;
  /** The removal waiting for confirmation. */
  removal?: ScaffoldRemovalView;
  onRetry?: () => void;
  onOpen?: (id: string) => void;
  onBack?: () => void;
  onToggle?: (id: string, enabled: boolean, scope: ScaffoldSetScope) => void;
  onAskRemove?: (id: string, scope?: ScaffoldSetScope) => void;
  onCancelRemove?: () => void;
  onConfirmRemove?: (id: string, scope?: ScaffoldSetScope) => void;
}

function originOf(
  origin: ScaffoldSetOrigin,
  host: ScaffoldLibraryViewProps['host'],
  t: ReturnType<typeof useT>,
): { label: string; tone: BadgeTone } {
  switch (origin) {
    case 'builtin':
      return { label: t('scaffold.ui.builtIn', 'Built in'), tone: 'neutral' };
    case 'plugin':
      return { label: t('scaffold.ui.plugin', 'Plugin'), tone: 'blue' };
    case 'host':
      // An org's sets are shared, not the person's own preference, so they take a neutral category tone.
      return host === 'org'
        ? { label: t('scaffold.ui.yourOrg', 'Your org'), tone: 'cyan' }
        : { label: t('scaffold.ui.thisComputer', 'This computer'), tone: 'magenta' };
    case 'personal':
      return { label: t('scaffold.ui.yours', 'Yours'), tone: 'magenta' };
    case 'workspace':
      return { label: t('scaffold.ui.thisRepository', 'This repository'), tone: 'magenta' };
  }
}

function OriginBadges({ set, host }: { set: ScaffoldSetView; host: ScaffoldLibraryViewProps['host'] }) {
  const t = useT();
  const origin = originOf(set.origin, host, t);
  return (
    <>
      <Badge tone={origin.tone}>{origin.label}</Badge>
      {set.overrides ? (
        <Badge>
          {t('scaffold.ui.replaces', 'Replaces {origin}', {
            origin: originOf(set.overrides, host, t).label.toLowerCase(),
          })}
        </Badge>
      ) : null}
      {set.error ? <Badge tone="red">{t('scaffold.ui.canTBeRead', "Can't be read")}</Badge> : null}
    </>
  );
}

function localizeBuiltin(set: ScaffoldSetView, t: ReturnType<typeof useT>): ScaffoldSetView {
  if (set.origin !== 'builtin' || set.id !== 'po-extension') return set;
  return {
    ...set,
    label: t('scaffold.ui.builtinLabel', 'Po extension'),
    description: t(
      'scaffold.ui.builtinDescription',
      'Po plugin packages and the features they add: tools, hooks, APIs, settings, cockpit views.',
    ),
  };
}

function summary(set: ScaffoldSetView, t: ReturnType<typeof useT>): string {
  const boilerplates = set.templates.filter((template) => template.kind === 'boilerplate').length;
  const features = set.templates.length - boilerplates;
  const owner =
    set.origin === 'plugin' && set.owner ? t('scaffold.ui.from', ' from {owner}', { owner: set.owner }) : '';
  const starters =
    boilerplates === 1
      ? t('scaffold.ui.starter', '{count} starter', { count: boilerplates })
      : t('scaffold.ui.starters', '{count} starters', { count: boilerplates });
  const additions =
    features === 1
      ? t('scaffold.ui.feature', '{count} feature', { count: features })
      : t('scaffold.ui.features', '{count} features', { count: features });
  return t('scaffold.ui.value', '{starters}, {features}{owner}', { starters, features: additions, owner });
}

/** Variable names a template asks for, required ones first. */
function variables(template: ScaffoldTemplate): { name: string; required: boolean }[] {
  const schema = template.variablesSchema as { properties?: Record<string, unknown>; required?: unknown };
  const required = new Set(Array.isArray(schema.required) ? schema.required.map(String) : []);
  return Object.keys(schema.properties ?? {})
    .map((name) => ({ name, required: required.has(name) }))
    .sort((a, b) => Number(b.required) - Number(a.required));
}

function SetSwitch({
  set,
  scope,
  label,
  checked = set.enabled,
  busy,
  onToggle,
}: {
  set: ScaffoldSetView;
  scope: ScaffoldSetScope;
  label: string;
  checked?: boolean;
  busy?: string;
  onToggle?: ScaffoldLibraryViewProps['onToggle'];
}) {
  return (
    <Switch
      aria-label={label}
      // A set that cannot be read is off for agents whatever its setting says.
      checked={checked && !set.error}
      disabled={busy !== undefined || Boolean(set.error)}
      onCheckedChange={(enabled) => onToggle?.(set.id, enabled, scope)}
    />
  );
}

/** True when the set has a template the Space page offers under New > From template. */
const inSpace = (set: ScaffoldSetView): boolean => set.templates.some((template) => isSpaceEligibleTemplate(template));

/**
 * What a switch at `scope` governs, as its name. A repository's switch reaches only agents working in it; the
 * Space page follows the host and personal choices, so only those name it.
 */
function switchLabel(set: ScaffoldSetView, scope: ScaffoldSetScope, t: ReturnType<typeof useT>): string {
  const value1 = set.label;
  if (scope === 'workspace')
    return t('scaffold.ui.agentsInThisRepositoryCanUse', 'Agents in this repository can use {value1}', { value1 });
  if (scope === 'personal')
    return inSpace(set)
      ? t('scaffold.ui.useInSpaceAndYourSessions', 'Use {value1} in Space and your agent sessions', { value1 })
      : t('scaffold.ui.agentsCanUseInYourSessions', 'Agents can use {value1} in your sessions', { value1 });
  return inSpace(set)
    ? t('scaffold.ui.useInSpaceAndAgentSessions', 'Use {value1} in Space and agent sessions', { value1 })
    : t('scaffold.ui.agentsCanUse', 'Agents can use {value1}', { value1 });
}

/** The list's one switch: the person's own choice where they have one, otherwise this page's. */
function listSwitch(props: ScaffoldLibraryViewProps, set: ScaffoldSetView, t: ReturnType<typeof useT>) {
  const scope = props.personal ? ('personal' as const) : props.scope;
  return { scope, label: switchLabel(set, scope, t) };
}

/** One more line under a switch of a set the Space page offers: whether this switch reaches Space. */
function SpaceReach({ set, scope }: { set: ScaffoldSetView; scope: ScaffoldSetScope }) {
  const t = useT();
  if (!inSpace(set)) return null;
  return (
    <SettingsRowDescription>
      {scope === 'workspace'
        ? t(
            'scaffold.ui.spaceIsNotChangedHere',
            'Space is not changed here. It follows the choice made in Settings, under Templates.',
          )
        : t('scaffold.ui.alsoListsInSpace', 'Also lists its templates in Space, under New, From template.')}
    </SettingsRowDescription>
  );
}

/** Where a set lives, in words a person on a hosted service can use; paths only where they are real. */
function SourceText({ set, host }: { set: ScaffoldSetView; host: ScaffoldLibraryViewProps['host'] }) {
  const t = useT();
  if (set.origin === 'personal') return <>{t('scaffold.ui.savedByYou', 'Saved by you')}</>;
  if (set.origin === 'host' && host === 'org') return <>{t('scaffold.ui.savedForYourOrg', 'Saved for your org')}</>;
  if (set.path) return <span className="font-mono break-all">{set.path}</span>;
  if (set.owner) return <span className="font-mono">{set.owner}</span>;
  return <>{t('scaffold.ui.shipsWithPo', 'Ships with Po')}</>;
}

function SetList(props: ScaffoldLibraryViewProps & { sets: readonly ScaffoldSetView[] }) {
  const t = useT();
  const { busy } = props;
  const sets = props.sets.map((set) => localizeBuiltin(set, t));
  if (sets.length === 0) {
    return (
      <EmptyState
        title={t('scaffold.ui.noTemplateSetsYet', 'No template sets yet')}
        description={t('scaffold.ui.askPoInHelpModeToSaveOne', 'Ask Po in Help mode to save one, and it appears here.')}
        className="py-12"
      />
    );
  }
  return (
    <>
      <SettingsCard asChild>
        <ul aria-label={t('scaffold.ui.templateSets', 'Template sets')}>
          {sets.map((set) => (
            <SettingsRow asChild key={set.id}>
              <li data-testid={`scaffold-set-${set.id}`} aria-busy={busy === set.id}>
                <SettingsRowText>
                  <SettingsRowTitle className="flex flex-wrap items-center gap-2">
                    {set.label}
                    <OriginBadges set={set} host={props.host} />
                  </SettingsRowTitle>
                  {set.description ? <SettingsRowDescription>{set.description}</SettingsRowDescription> : null}
                  {set.error ? (
                    <SettingsRowDescription className="text-po-red first-letter:normal-case">
                      {t('scaffold.ui.libraryError', 'This template set could not be read: {error}', {
                        error: set.error,
                      })}
                    </SettingsRowDescription>
                  ) : (
                    <SettingsRowDescription>{summary(set, t)}</SettingsRowDescription>
                  )}
                  {props.error && props.errorAt === set.id ? (
                    <p role="alert" className="text-sm text-po-red">
                      {props.error}
                    </p>
                  ) : null}
                </SettingsRowText>
                <div className="flex items-center gap-2">
                  <SetSwitch set={set} busy={busy} onToggle={props.onToggle} {...listSwitch(props, set, t)} />
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={t('scaffold.ui.open', 'Open {value1}', { value1: set.label })}
                    onClick={() => props.onOpen?.(set.id)}
                  >
                    <ChevronRightIcon className="size-3.5" />
                  </Button>
                </div>
              </li>
            </SettingsRow>
          ))}
        </ul>
      </SettingsCard>
      <p className="text-sm text-po-dim">
        {t(
          'scaffold.ui.toAddATemplateSetAskPo',
          'To add a template set, ask Po in Help mode. It appears here when saved.',
        )}
      </p>
    </>
  );
}

function SetDetail(props: ScaffoldLibraryViewProps & { set: ScaffoldSetView }) {
  const t = useT();
  const { scope, busy, host } = props;
  const set = localizeBuiltin(props.set, t);
  const removable = set.origin === scope || (props.personal === true && set.origin === 'personal');
  return (
    <div className="flex flex-col gap-5">
      <div>
        <Button variant="ghost" size="sm" onClick={props.onBack}>
          <ArrowLeftIcon className="size-3.5" />
          {t('scaffold.ui.allTemplateSets', 'All template sets')}
        </Button>
      </div>
      <SettingsSection>
        <SettingsSectionHeader>
          <SettingsSectionTitle className="flex flex-wrap items-center gap-2">
            {set.label}
            <OriginBadges set={set} host={host} />
          </SettingsSectionTitle>
          {set.description ? <SettingsSectionDescription>{set.description}</SettingsSectionDescription> : null}
        </SettingsSectionHeader>
        <SettingsCard>
          {props.personal ? (
            <>
              {/* A person's own set has no org choice to make, and a person outside any org has none either. */}
              {set.origin === 'personal' || host !== 'org' ? null : (
                <SettingsRow>
                  <SettingsRowText>
                    <SettingsRowTitle>
                      {t('scaffold.ui.onForEveryoneInYourOrg', 'On for everyone in your org')}
                    </SettingsRowTitle>
                    <SettingsRowDescription>
                      {t(
                        'scaffold.ui.yourOrgSChoiceAnyoneInTheOrg',
                        "Your org's choice. Anyone in the org can change it.",
                      )}
                    </SettingsRowDescription>
                  </SettingsRowText>
                  <SetSwitch
                    set={set}
                    scope="host"
                    label={t('scaffold.ui.everyoneInYourOrgCanUse', 'Everyone in your org can use {value1}', {
                      value1: set.label,
                    })}
                    checked={set.hostEnabled ?? set.enabled}
                    busy={busy}
                    onToggle={props.onToggle}
                  />
                </SettingsRow>
              )}
              <SettingsRow>
                <SettingsRowText>
                  <SettingsRowTitle>{t('scaffold.ui.onInYourSessions', 'On in your sessions')}</SettingsRowTitle>
                  <SettingsRowDescription>
                    {set.origin === 'personal'
                      ? t('scaffold.ui.onlyYouSeeThisSet', 'Only you see this set.')
                      : t('scaffold.ui.onlyYouOverridesYourOrgSChoice', "Only you. Overrides your org's choice.")}
                  </SettingsRowDescription>
                  <SpaceReach set={set} scope="personal" />
                </SettingsRowText>
                <SetSwitch
                  set={set}
                  scope="personal"
                  label={switchLabel(set, 'personal', t)}
                  busy={busy}
                  onToggle={props.onToggle}
                />
              </SettingsRow>
            </>
          ) : (
            <SettingsRow>
              <SettingsRowText>
                <SettingsRowTitle>
                  {scope === 'workspace'
                    ? t('scaffold.ui.agentsInThisRepositoryCanUseThisSet', 'Agents in this repository can use this set')
                    : inSpace(set)
                      ? t('scaffold.ui.useThisSetInSpaceAndAgentSessions', 'Use this set in Space and agent sessions')
                      : t('scaffold.ui.agentsCanUseThisSet', 'Agents can use this set')}
                </SettingsRowTitle>
                <SettingsRowDescription>
                  {scope === 'workspace'
                    ? t(
                        'scaffold.ui.appliesToSessionsInThisRepositoryEvenIf',
                        'Applies to sessions in this repository, even if the set is off on this computer.',
                      )
                    : t(
                        'scaffold.ui.appliesToEveryRepositoryThatHasNotChosen',
                        'Applies to every repository that has not chosen otherwise.',
                      )}
                </SettingsRowDescription>
                <SpaceReach set={set} scope={scope} />
              </SettingsRowText>
              <SetSwitch
                set={set}
                scope={scope}
                label={switchLabel(set, scope, t)}
                busy={busy}
                onToggle={props.onToggle}
              />
            </SettingsRow>
          )}
          <SettingsRow>
            <SettingsRowText>
              <SettingsRowTitle>{t('scaffold.ui.source', 'Source')}</SettingsRowTitle>
              {/* A path or package name is literal: keep its first letter as written. */}
              <SettingsRowDescription className="first-letter:normal-case">
                <SourceText set={set} host={host} />
              </SettingsRowDescription>
            </SettingsRowText>
            {removable ? (
              <Button
                variant="danger-outline"
                size="sm"
                disabled={busy !== undefined}
                onClick={() => props.onAskRemove?.(set.id)}
              >
                <TrashIcon className="size-3.5" />
                {t('scaffold.ui.removeSet', 'Remove set')}
              </Button>
            ) : null}
          </SettingsRow>
        </SettingsCard>
        {set.error ? (
          <p role="alert" className="text-sm text-po-red">
            {t('scaffold.ui.libraryError', 'This template set could not be read: {error}', { error: set.error })}
          </p>
        ) : null}
      </SettingsSection>

      {set.layers && set.layers.length > 0 ? (
        <SourcesSection
          set={set}
          layers={set.layers}
          scope={scope}
          host={host}
          personal={props.personal}
          busy={busy}
          onToggle={props.onToggle}
          onAskRemove={props.onAskRemove}
        />
      ) : null}

      {set.templates.length > 0 ? (
        <SettingsSection>
          <SettingsSectionHeader>
            <SettingsSectionTitle>{t('scaffold.ui.templates', 'Templates')}</SettingsSectionTitle>
            <SettingsSectionDescription>
              {t(
                'scaffold.ui.whatAnAgentCanStartOrAddWith',
                'What an agent can start or add with this set, and what it asks for.',
              )}
            </SettingsSectionDescription>
          </SettingsSectionHeader>
          <SettingsCard asChild>
            <ul aria-label={t('scaffold.ui.templatesIn', 'Templates in {value1}', { value1: set.label })}>
              {set.templates.map((template) => (
                <SettingsRow asChild key={`${template.kind}:${template.name}`}>
                  <li>
                    <SettingsRowText>
                      <SettingsRowTitle className="flex flex-wrap items-center gap-2">
                        <span className="font-mono">{template.name}</span>
                        <Badge tone={template.kind === 'boilerplate' ? 'teal' : 'violet'}>
                          {template.kind === 'boilerplate'
                            ? t('scaffold.ui.starter_43822', 'Starter')
                            : t('scaffold.ui.feature_ad565', 'Feature')}
                        </Badge>
                      </SettingsRowTitle>
                      {template.description ? (
                        <SettingsRowDescription>{template.description}</SettingsRowDescription>
                      ) : null}
                      {variables(template).length > 0 ? (
                        <SettingsRowDescription className="flex flex-wrap gap-1.5">
                          {variables(template).map((variable) => (
                            <span key={variable.name} className="font-mono">
                              {variable.name}
                              {variable.required ? '' : '?'}
                            </span>
                          ))}
                        </SettingsRowDescription>
                      ) : null}
                    </SettingsRowText>
                  </li>
                </SettingsRow>
              ))}
            </ul>
          </SettingsCard>
        </SettingsSection>
      ) : null}

      {set.files && set.files.length > 0 ? (
        <SettingsSection>
          <SettingsSectionHeader>
            <SettingsSectionTitle>{t('scaffold.ui.files', 'Files')}</SettingsSectionTitle>
          </SettingsSectionHeader>
          <SettingsCard asChild>
            <ul aria-label={t('scaffold.ui.filesIn', 'Files in {value1}', { value1: set.label })}>
              {set.files.map((file) => (
                <SettingsRow asChild key={file} className="py-2">
                  <li className="font-mono text-sm break-all text-po-text">{file}</li>
                </SettingsRow>
              ))}
            </ul>
          </SettingsCard>
        </SettingsSection>
      ) : null}
    </div>
  );
}

function placeOfOrigin(
  origin: ScaffoldSetOrigin,
  host: ScaffoldLibraryViewProps['host'],
  t: ReturnType<typeof useT>,
): string {
  if (origin === 'personal') return t('scaffold.ui.yourSets', 'your sets');
  if (origin === 'workspace') return t('scaffold.ui.thisRepositoryPlace', 'this repository');
  return host === 'org'
    ? t('scaffold.ui.yourOrgPlace', 'your org')
    : t('scaffold.ui.thisComputerPlace', 'this computer');
}

function SourcesSection({
  set,
  layers,
  scope,
  host,
  personal,
  busy,
  onToggle,
  onAskRemove,
}: {
  set: ScaffoldSetView;
  layers: readonly ScaffoldSetLayer[];
  scope: ScaffoldSetScope;
  host: ScaffoldLibraryViewProps['host'];
  personal?: boolean;
  busy?: string;
  onToggle?: ScaffoldLibraryViewProps['onToggle'];
  onAskRemove?: ScaffoldLibraryViewProps['onAskRemove'];
}) {
  const t = useT();
  const toggleScope: ScaffoldSetScope = personal ? 'personal' : scope;
  return (
    <SettingsSection>
      <SettingsSectionHeader>
        <SettingsSectionTitle>{t('scaffold.ui.sources', 'Sources')}</SettingsSectionTitle>
        <SettingsSectionDescription>
          {t(
            'scaffold.ui.sourcesDescription',
            'Each source contributing to this set. Turn one off or remove a saved overlay without affecting the others.',
          )}
        </SettingsSectionDescription>
      </SettingsSectionHeader>
      <SettingsCard asChild>
        <ul aria-label={t('scaffold.ui.sourcesIn', 'Sources in {value1}', { value1: set.label })}>
          {layers.map((layer) => {
            const badge = originOf(layer.origin, host, t);
            const removable =
              (layer.origin === scope || (personal === true && layer.origin === 'personal')) &&
              (layer.origin === 'host' || layer.origin === 'personal' || layer.origin === 'workspace');
            const layerScope =
              layer.origin === 'host' || layer.origin === 'personal' || layer.origin === 'workspace'
                ? layer.origin
                : undefined;
            const conflictCount = layer.conflicts?.length ?? 0;
            const isUnadmitted = layer.errorCode === 'replaces_unadmitted';
            return (
              <SettingsRow asChild key={`${layer.origin}:${layer.sourceId}`}>
                <li
                  data-testid={`scaffold-layer-${layer.origin}-${layer.sourceId}`}
                  aria-busy={busy === layer.sourceId}
                >
                  <SettingsRowText>
                    <SettingsRowTitle className="flex flex-wrap items-center gap-2">
                      <span className="font-mono">{layer.sourceId}</span>
                      <Badge tone={badge.tone}>{badge.label}</Badge>
                      {layer.mode === 'extend' ? (
                        <Badge>{t('scaffold.ui.layerExtends', 'Extends')}</Badge>
                      ) : layer.mode === 'replace-set' ? (
                        <Badge>{t('scaffold.ui.layerReplacesSet', 'Replaces set')}</Badge>
                      ) : null}
                      {isUnadmitted ? (
                        <Badge tone="yellow">{t('scaffold.ui.layerNeedsApproval', 'Needs approval')}</Badge>
                      ) : layer.error || layer.errorCode ? (
                        <Badge tone="red">{t('scaffold.ui.canTBeRead', "Can't be read")}</Badge>
                      ) : null}
                      {conflictCount > 0 ? (
                        <Badge tone="yellow">
                          {conflictCount === 1
                            ? t('scaffold.ui.oneConflict', '1 conflict')
                            : t('scaffold.ui.manyConflicts', '{count} conflicts', { count: conflictCount })}
                        </Badge>
                      ) : null}
                    </SettingsRowTitle>
                    <SettingsRowDescription className="first-letter:normal-case">
                      {layer.owner ? <span className="font-mono">{layer.owner}</span> : null}
                      {!layer.owner && layer.path ? <span className="font-mono break-all">{layer.path}</span> : null}
                      {!layer.owner && !layer.path ? badge.label : null}
                      {' · '}
                      {layer.templates.length === 1
                        ? t('scaffold.ui.oneTemplate', '1 template')
                        : t('scaffold.ui.manyTemplates', '{count} templates', { count: layer.templates.length })}
                    </SettingsRowDescription>
                    {layer.error ? (
                      <SettingsRowDescription className="text-po-red first-letter:normal-case">
                        {layer.error}
                      </SettingsRowDescription>
                    ) : null}
                    {layer.recoveryAction ? (
                      <SettingsRowDescription>{layer.recoveryAction}</SettingsRowDescription>
                    ) : null}
                    {conflictCount > 0 ? (
                      <SettingsRowDescription className="text-po-yellow first-letter:normal-case">
                        {layer.conflicts!.map((c) => `${c.kind}:${c.name} (${c.reason})`).join(', ')}
                      </SettingsRowDescription>
                    ) : null}
                  </SettingsRowText>
                  <div className="flex items-center gap-2">
                    <Switch
                      aria-label={t('scaffold.ui.useSource', 'Use source {sourceId}', { sourceId: layer.sourceId })}
                      checked={layer.enabled && !layer.error}
                      disabled={busy !== undefined || Boolean(layer.error)}
                      onCheckedChange={(enabled) => onToggle?.(layer.sourceId, enabled, toggleScope)}
                    />
                    {removable && layerScope ? (
                      <Button
                        variant="danger-outline"
                        size="icon"
                        aria-label={t('scaffold.ui.removeSourceFrom', 'Remove {sourceId} from {place}', {
                          sourceId: layer.sourceId,
                          place: placeOfOrigin(layerScope, host, t),
                        })}
                        disabled={busy !== undefined}
                        onClick={() => onAskRemove?.(layer.sourceId, layerScope)}
                      >
                        <TrashIcon className="size-3.5" />
                      </Button>
                    ) : null}
                  </div>
                </li>
              </SettingsRow>
            );
          })}
        </ul>
      </SettingsCard>
    </SettingsSection>
  );
}

/** What agents get under the id once the set is gone, in one sentence about this page's scope only. */
function outcomeText(
  removal: ScaffoldRemovalView,
  label: string,
  host: ScaffoldLibraryViewProps['host'],
  t: ReturnType<typeof useT>,
): string {
  const origin = removal.activeAfter ? originOf(removal.activeAfter, host, t).label : '';
  if (removal.outcome === 'active')
    return t('scaffold.ui.outcomeActive', '"{label}" ({origin}) will be used instead.', { label, origin });
  if (removal.outcome === 'off')
    return t('scaffold.ui.outcomeOff', '"{label}" ({origin}) stays, but it is turned off.', { label, origin });
  return t('scaffold.ui.outcomeNone', 'Nothing else provides "{label}".', { label });
}

/** Where a set is removed from, as the end of "Remove X from ...". */
function placeOf(
  target: { origin: ScaffoldSetOrigin },
  host: ScaffoldLibraryViewProps['host'],
  t: ReturnType<typeof useT>,
): string {
  return placeOfOrigin(target.origin, host, t);
}

function findRemovalTarget(
  sets: readonly ScaffoldSetView[] | undefined,
  removal: ScaffoldRemovalView | undefined,
): { id: string; label: string; origin: ScaffoldSetOrigin; enabled: boolean; error?: string } | undefined {
  if (!removal || !sets) return undefined;
  const direct = sets.find((set) => set.id === removal.id && (!removal.scope || set.origin === removal.scope));
  if (direct) return direct;
  for (const set of sets) {
    const layer = set.layers?.find(
      (entry) => entry.sourceId === removal.id && (!removal.scope || entry.origin === removal.scope),
    );
    if (layer) {
      return {
        id: layer.sourceId,
        label: layer.sourceId,
        origin: layer.origin,
        enabled: layer.enabled,
        ...(layer.error ? { error: layer.error } : {}),
      };
    }
  }
  return undefined;
}

/**
 * The Templates settings page: every template set this place sees, which ones
 * agents may use, and the templates, variables and files inside each.
 */
export function ScaffoldLibraryView(props: ScaffoldLibraryViewProps) {
  const t = useT();
  const { sets, error, selected, removal, busy } = props;
  const open = selected === undefined ? undefined : sets?.find((set) => set.id === selected);
  const removing = findRemovalTarget(sets, removal);
  // A refused change is shown on its own row while the list is up; anywhere else it leads the page.
  const inline = !open && props.errorAt !== undefined && sets?.some((set) => set.id === props.errorAt) === true;
  // Explicit removal scope wins when removing a nested source layer; otherwise personal sets use personal.
  const removingScope: ScaffoldSetScope =
    removal?.scope ?? (removing?.origin === 'personal' ? 'personal' : props.scope);
  return (
    <div data-testid="scaffold-library" className="flex flex-col gap-3">
      {error && !inline ? (
        <div className="flex flex-wrap items-center gap-3">
          <p role="alert" className="text-sm text-po-red">
            {error}
          </p>
          {props.loadFailed ? (
            <Button size="sm" onClick={props.onRetry}>
              {t('scaffold.ui.retry', 'Retry')}
            </Button>
          ) : null}
        </div>
      ) : null}
      {sets === undefined ? (
        // A list that failed to load is not a list that is still loading, and not an empty one.
        props.loadFailed ? null : (
          <p role="status" className="text-sm text-po-dim">
            {t('scaffold.ui.loadingTemplateSets', 'Loading template sets…')}
          </p>
        )
      ) : open ? (
        <SetDetail {...props} set={open} />
      ) : (
        <SetList {...props} sets={sets} />
      )}
      <Dialog open={removing !== undefined} onOpenChange={(next) => (next ? undefined : props.onCancelRemove?.())}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {removal?.changed
                ? t('scaffold.ui.somethingChanged', 'Something changed')
                : t('scaffold.ui.removeFrom', 'Remove "{label}" from {place}?', {
                    label: removing?.label ?? '',
                    place: removing ? placeOf(removing, props.host, t) : '',
                  })}
            </DialogTitle>
          </DialogHeader>
          <DialogBody>
            {removal && removing ? (
              <div className="flex flex-col gap-3">
                <DialogDescription>
                  {removal.changed
                    ? t(
                        'scaffold.ui.removeChanged',
                        '"{label}" or what replaces it changed since you opened this. {outcome} Remove anyway?',
                        { label: removing.label, outcome: outcomeText(removal, removing.label, props.host, t) },
                      )
                    : t('scaffold.ui.removeDeletes', 'This deletes its files and cannot be undone. {outcome}', {
                        outcome: outcomeText(removal, removing.label, props.host, t),
                      })}
                  {!removal.changed && removing.enabled && !removing.error
                    ? ` ${t('scaffold.ui.toPauseInstead', 'To pause your copy instead, turn it off.')}`
                    : null}
                </DialogDescription>
                {removal.templateOutcomes && removal.templateOutcomes.length > 0 ? (
                  <ul className="flex flex-col gap-1 text-sm text-po-dim">
                    {removal.templateOutcomes.map((item) => (
                      <li key={`${item.kind}:${item.name}`} className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono text-po-text">
                          {item.kind}:{item.name}
                        </span>
                        <span>
                          {item.activeAfter
                            ? t('scaffold.ui.templateOutcomeFallback', 'falls back to {origin}', {
                                origin: originOf(item.activeAfter, props.host, t).label.toLowerCase(),
                              })
                            : t('scaffold.ui.templateOutcomeRemoved', 'removed')}
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            ) : null}
          </DialogBody>
          <DialogFooter>
            <Button onClick={props.onCancelRemove}>{t('scaffold.ui.cancel', 'Cancel')}</Button>
            {removal && removing && !removal.changed && removing.enabled && !removing.error ? (
              <Button
                disabled={busy !== undefined}
                onClick={() => {
                  props.onCancelRemove?.();
                  props.onToggle?.(removing.id, false, removingScope);
                }}
              >
                {t('scaffold.ui.turnItOff', 'Turn it off')}
              </Button>
            ) : null}
            <Button
              variant="danger-outline"
              aria-busy={busy !== undefined}
              disabled={busy !== undefined}
              onClick={() => (removing ? props.onConfirmRemove?.(removing.id, removal?.scope) : undefined)}
            >
              {t('scaffold.ui.remove', 'Remove')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
