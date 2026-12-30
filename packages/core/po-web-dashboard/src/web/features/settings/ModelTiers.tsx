import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  KebabIcon,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  SettingsCard,
  SettingsNote,
  SettingsRow,
  SettingsRowDescription,
  SettingsRowText,
  SettingsRowTitle,
  SettingsSection,
  SettingsSectionDescription,
  SettingsSectionHeader,
  SettingsSectionTitle,
  Skeleton,
  Switch,
} from '@agimon-ai/po-web-components';
import { useEffect, useState } from 'react';

import {
  MODEL_TIER_NAMES,
  THINKING_LEVELS,
  type ModelHealthEntryView,
  type ModelTierName,
  type ModelTiersView,
  type SettingsModel,
} from '../../../types/settings';
import {
  clearModelHealth,
  readDefaultModel,
  readDefaultTier,
  readModelHealth,
  readModelTiers,
  readSettingsModels,
  writeDefaultTier,
  writeModelTiers,
} from '../../lib/settingsApi';
import { useDashboardState } from '../../stores/dashboardStateStore';

const MAX_TIER_MODELS = 8;
/** The thinking picker value for "no explicit effort". */
const MODEL_DEFAULT = 'default';
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;

/** The base `provider/id` of a tier entry, without a `:level` suffix. */
function baseOf(model: string): string {
  const colon = model.lastIndexOf(':');
  return colon > 0 && (THINKING_LEVELS as readonly string[]).includes(model.slice(colon + 1))
    ? model.slice(0, colon)
    : model;
}

/** The cooldown that applies to a model: its own, or its provider's. */
export function healthFor(model: string, entries: readonly ModelHealthEntryView[], now: number) {
  const base = baseOf(model);
  const provider = base.slice(0, base.indexOf('/'));
  return entries.find(
    (entry) => entry.until > now && (entry.key === base || (entry.scope === 'provider' && entry.key === provider)),
  );
}

/** The first model of a tier, without its effort; new sessions start on it when the tier is the default. */
export function tierLead(tiers: ModelTiersView, tier: ModelTierName): string | undefined {
  const lead = tiers[tier].models[0];
  return lead ? baseOf(lead) : undefined;
}

/** The saved default tier, kept only while that tier still has models; an empty tier falls back to the default model. */
export function activeDefaultTier(tiers: ModelTiersView | undefined, tier: ModelTierName | null | undefined) {
  if (!tiers || !tier) return undefined;
  return tiers[tier].models.length > 0 ? tier : undefined;
}

/** Hosts older than the default-tier route answer 404; hide the switch there instead of failing on every toggle. */
export function hostHasDefaultTier(result: { ok: boolean; status?: number }) {
  return result.ok || result.status !== HTTP_NOT_FOUND;
}
/** Keeps a workspace's dashboard state apart from the host page's, so one page never shows the other's values. */
export function scopedKey(key: string, workspaceId: string | undefined) {
  return workspaceId ? `${key}@workspace/${workspaceId}` : key;
}

export function ModelTiersSection({
  revision,
  readOnly,
  workspaceId,
  onSaved,
}: {
  revision: unknown;
  readOnly: boolean;
  /** Read and write this workspace's tiers instead of the host's. */
  workspaceId?: string;
  /** Called after a change saves, so a workspace page can refresh which settings it overrides. */
  onSaved?: () => void;
}) {
  const t = useT();
  const [models, setModels] = useDashboardState<readonly SettingsModel[]>(
    scopedKey('providers/default-model/options', workspaceId),
    [],
  );
  const [defaultModel, setDefaultModel] = useDashboardState<string | null>(
    scopedKey('providers/default-model', workspaceId),
    null,
  );
  const [defaultTier, setDefaultTier] = useState<ModelTierName | null>(null);
  const [defaultTierSupported, setDefaultTierSupported] = useState(false);
  const [tiers, setTiers] = useState<ModelTiersView>();
  const [health, setHealth] = useState<{ now: number; entries: ModelHealthEntryView[] }>({ now: 0, entries: [] });
  const [attempt, setAttempt] = useState(0);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');
  const [denied, setDenied] = useState(false);
  const reload = () => setAttempt((value) => value + 1);
  useEffect(() => {
    let stopped = false;
    setLoading(true);
    void Promise.all([
      readModelTiers(workspaceId),
      readModelHealth(),
      readSettingsModels(),
      readDefaultModel(workspaceId),
      readDefaultTier(workspaceId),
    ]).then(([tierResult, healthResult, modelResult, defaultResult, defaultTierResult]) => {
      if (stopped) return;
      setLoading(false);
      setTiers(tierResult.ok ? tierResult.tiers : undefined);
      setDenied(!tierResult.ok && tierResult.status === HTTP_FORBIDDEN);
      if (healthResult.ok) setHealth({ now: healthResult.now, entries: healthResult.entries });
      if (modelResult.ok) setModels(modelResult.models);
      if (defaultResult.ok) setDefaultModel(defaultResult.model);
      setDefaultTierSupported(hostHasDefaultTier(defaultTierResult));
      if (defaultTierResult.ok) setDefaultTier(defaultTierResult.tier);
    });
    return () => {
      stopped = true;
    };
  }, [revision, attempt, setModels, setDefaultModel, workspaceId]);
  function deniedOr(status: number | undefined, fallback: string) {
    return status === HTTP_UNAUTHORIZED || status === HTTP_FORBIDDEN
      ? t('webDashboard.settings.modelTiers.verify', 'Verify your access to change model tiers.')
      : fallback;
  }
  /** Start new sessions on a tier's models, or clear it with null so they fall back to the default model. */
  async function chooseDefault(tier: ModelTierName | null) {
    if (!tiers || readOnly || loading || saving) return;
    if (tier && tiers[tier].models.length === 0) return;
    setNotice('');
    setSaving(true);
    const result = await writeDefaultTier(tier, workspaceId);
    setSaving(false);
    if (result.ok) {
      setDefaultTier(result.tier);
      onSaved?.();
    } else
      setNotice(
        deniedOr(
          result.status,
          t('webDashboard.settings.modelTiers.defaultFailed', 'Couldn’t change the default model. Try again.'),
        ),
      );
  }
  async function save(next: ModelTiersView) {
    if (!tiers || readOnly || loading || saving) return;
    setNotice('');
    setSaving(true);
    const result = await writeModelTiers(tiers, next, workspaceId);
    setSaving(false);
    if (result.ok) {
      setTiers(result.tiers);
      onSaved?.();
    } else if (result.status === HTTP_CONFLICT) {
      setNotice(
        t(
          'webDashboard.settings.modelTiers.conflict',
          'Model tiers changed elsewhere. Review the latest tiers and try again.',
        ),
      );
      reload();
    } else
      setNotice(
        deniedOr(
          result.status,
          t('webDashboard.settings.modelTiers.saveFailed', 'Couldn’t save model tiers. Try again.'),
        ),
      );
  }
  async function retry(model: string) {
    const result = await clearModelHealth(model);
    if (result.ok) setHealth({ now: result.now, entries: result.entries });
    else setNotice(t('webDashboard.settings.modelTiers.retryFailed', 'Couldn’t clear that model’s status. Try again.'));
  }
  return (
    <ModelTiers
      models={models}
      tiers={tiers}
      defaultModel={defaultModel}
      defaultTier={defaultTier}
      health={health.entries}
      now={health.now || Date.now()}
      loading={loading}
      disabled={readOnly || loading || saving}
      denied={denied}
      notice={notice}
      onRetry={reload}
      onChange={save}
      {...(defaultTierSupported ? { onDefaultChange: (tier: ModelTierName | null) => void chooseDefault(tier) } : {})}
      onTryAgain={retry}
    />
  );
}

function tierTitle(t: ReturnType<typeof useT>, tier: ModelTierName) {
  return tier === 'fast'
    ? t('webDashboard.settings.modelTiers.fast', 'Small')
    : tier === 'standard'
      ? t('webDashboard.settings.modelTiers.standard', 'Standard')
      : t('webDashboard.settings.modelTiers.strong', 'Strong');
}

function tierDescription(t: ReturnType<typeof useT>, tier: ModelTierName) {
  return tier === 'fast'
    ? t(
        'webDashboard.settings.modelTiers.fastDescription',
        'Wake checks, summaries, voice, lint review, reviews and goal review.',
      )
    : tier === 'standard'
      ? t('webDashboard.settings.modelTiers.standardDescription', 'Subagents.')
      : null;
}

function failureLabel(t: ReturnType<typeof useT>, kind: ModelHealthEntryView['kind']) {
  switch (kind) {
    case 'billing':
      return t('webDashboard.settings.modelTiers.kind.billing', 'no credit');
    case 'auth':
      return t('webDashboard.settings.modelTiers.kind.auth', 'sign-in needed');
    case 'rate_limit':
      return t('webDashboard.settings.modelTiers.kind.rateLimit', 'rate limited');
    case 'unavailable':
      return t('webDashboard.settings.modelTiers.kind.unavailable', 'unavailable');
    default:
      return t('webDashboard.settings.modelTiers.kind.transient', 'not responding');
  }
}

export function ModelTiers({
  models,
  tiers,
  defaultModel,
  defaultTier: savedDefaultTier,
  health,
  now,
  disabled,
  loading,
  denied,
  notice,
  onRetry,
  onChange,
  onDefaultChange,
  onTryAgain,
}: {
  models: readonly SettingsModel[];
  tiers: ModelTiersView | undefined;
  /** The saved model new sessions fall back to when no tier is the default or the tier has no model available. */
  defaultModel?: string | null;
  /** The tier new sessions start on: its first available model, then the next, then the default model. */
  defaultTier?: ModelTierName | null;
  health: readonly ModelHealthEntryView[];
  now: number;
  disabled?: boolean;
  loading?: boolean;
  denied?: boolean;
  notice?: string;
  onRetry?: () => void;
  onChange: (tiers: ModelTiersView) => void;
  /** Make a tier the default for new sessions, or clear the default with null. */
  onDefaultChange?: (tier: ModelTierName | null) => void;
  onTryAgain: (model: string) => void;
}) {
  const t = useT();
  const catalog = new Map(models.map((model) => [model.value, model]));
  const time = (until: number) => new Date(until).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const defaultTier = activeDefaultTier(tiers, savedDefaultTier);
  const labelOf = (value: string) => {
    const model = catalog.get(baseOf(value));
    return model ? model.group + ' · ' + model.label : baseOf(value);
  };
  return (
    <SettingsSection id="model-tiers" tabIndex={-1}>
      <SettingsSectionHeader>
        <SettingsSectionTitle>{t('webDashboard.settings.modelTiers.title', 'Model tiers')}</SettingsSectionTitle>
      </SettingsSectionHeader>
      <SettingsSectionDescription className="max-w-none">
        {t(
          'webDashboard.settings.modelTiers.descriptionWithDefault',
          'Turn on Default for new sessions to start new sessions on that tier’s first model. Open conversations keep their model.',
        )}
      </SettingsSectionDescription>
      {tiers && defaultModel && !defaultTier && (
        <SettingsNote data-testid="model-tier-default-outside">
          {t(
            'webDashboard.settings.modelTiers.defaultFallback',
            'New sessions start on {model}. Turn on a tier to start them on that tier’s models instead.',
            { model: labelOf(defaultModel) },
          )}
        </SettingsNote>
      )}
      {notice && (
        <p role="alert" className="text-sm text-po-red">
          {notice}
        </p>
      )}
      {!tiers && loading ? (
        <Skeleton className="h-40 w-full" />
      ) : !tiers ? (
        <p role="alert" className="text-sm text-po-red">
          {denied
            ? t('webDashboard.settings.modelTiers.denied', 'Only the host owner can view model tiers.')
            : t(
                'webDashboard.settings.modelTiers.failed',
                'Couldn’t load model tiers. Your saved tiers haven’t changed.',
              )}
          {onRetry && (
            <Button variant="ghost" size="sm" onClick={onRetry}>
              {t('webDashboard.settings.modelTiers.retry', 'Try again')}
            </Button>
          )}
        </p>
      ) : (
        MODEL_TIER_NAMES.map((tier) => {
          const entry = tiers[tier];
          const order = entry.models;
          const taken = new Set(order.map(baseOf));
          const available = models.filter((model) => !taken.has(model.value));
          const set = (change: Partial<ModelTiersView[ModelTierName]>) => {
            const next = { ...entry, ...change };
            if (next.thinking === undefined) delete next.thinking;
            onChange({ ...tiers, [tier]: next });
          };
          const move = (index: number, offset: number) => {
            const next = [...order];
            const item = next.splice(index, 1);
            next.splice(index + offset, 0, ...item);
            set({ models: next });
          };
          const levelOf = (value: string) => {
            const level = value.slice(baseOf(value).length + 1);
            return level || undefined;
          };
          // Each entry shows its own effort; a tier-wide effort still applies to entries without one.
          const effectiveThinking = (value: string) => levelOf(value) ?? entry.thinking;
          // Saving a row's effort writes every row's effort onto its entry, so nothing stays hidden at tier level.
          const setRowThinking = (index: number, level: string) => {
            const next = order.map((value, position) => {
              const chosen =
                position === index ? (level === MODEL_DEFAULT ? undefined : level) : effectiveThinking(value);
              return chosen ? `${baseOf(value)}:${chosen}` : baseOf(value);
            });
            set({ models: next, thinking: undefined });
          };
          return (
            <SettingsCard key={tier} data-testid={`model-tier-${tier}`}>
              <SettingsRow>
                <SettingsRowText>
                  <SettingsRowTitle>{tierTitle(t, tier)}</SettingsRowTitle>
                  {(tier !== 'strong' || order.length === 0) && (
                    <SettingsRowDescription>
                      {tierDescription(t, tier)}{' '}
                      {order.length === 0 && t('webDashboard.settings.modelTiers.empty', 'No models yet.')}
                    </SettingsRowDescription>
                  )}
                  {onDefaultChange && (
                    <label className="mt-1 flex min-h-11 w-fit items-center gap-2 text-sm text-po-text sm:min-h-8">
                      <Switch
                        data-testid={`model-tier-${tier}-default`}
                        checked={defaultTier === tier}
                        disabled={disabled || order.length === 0}
                        onCheckedChange={(checked) => onDefaultChange(checked ? tier : null)}
                      />
                      <span>
                        {t('webDashboard.settings.modelTiers.useAsDefault', 'Default for new sessions')}
                        {defaultTier === tier && order[0] && (
                          <span className="text-po-dim">
                            {' · '}
                            {t('webDashboard.settings.modelTiers.defaultStartsOn', 'starts on {model}', {
                              model: labelOf(order[0]),
                            })}
                          </span>
                        )}
                      </span>
                    </label>
                  )}
                </SettingsRowText>
                {available.length > 0 && order.length < MAX_TIER_MODELS && (
                  <Select
                    disabled={disabled}
                    value=""
                    onValueChange={(value) => {
                      if (available.some((model) => model.value === value)) set({ models: [...order, value] });
                    }}
                  >
                    <SelectTrigger
                      aria-label={t('webDashboard.settings.modelTiers.add', 'Add a model to {tier}', {
                        tier: tierTitle(t, tier),
                      })}
                      className="min-h-11 w-full sm:min-h-8 sm:w-64"
                    >
                      <SelectValue placeholder={t('webDashboard.settings.modelTiers.addPlaceholder', 'Add model')} />
                    </SelectTrigger>
                    <SelectContent>
                      {available.map((model) => (
                        <SelectItem key={model.value} value={model.value}>
                          {model.group} · {model.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              </SettingsRow>
              {order.map((value, index) => {
                const model = catalog.get(baseOf(value));
                const cooling = healthFor(value, health, now);
                return (
                  <SettingsRow key={value} className="flex-nowrap gap-3 py-2">
                    <span className="w-6 shrink-0 text-sm text-po-dim tabular-nums">{index + 1}</span>
                    <SettingsRowText>
                      <SettingsRowTitle>{model ? model.group + ' · ' + model.label : baseOf(value)}</SettingsRowTitle>
                      {cooling && (
                        <SettingsRowDescription className="text-po-orange">
                          {t('webDashboard.settings.modelTiers.cooling', 'Skipped until {time}: {reason}', {
                            time: time(cooling.until),
                            reason: failureLabel(t, cooling.kind),
                          })}
                        </SettingsRowDescription>
                      )}
                    </SettingsRowText>
                    <Select
                      disabled={disabled}
                      value={effectiveThinking(value) ?? MODEL_DEFAULT}
                      onValueChange={(level) => {
                        if (level) setRowThinking(index, level);
                      }}
                    >
                      <SelectTrigger
                        aria-label={t('webDashboard.settings.modelTiers.thinkingFor', 'Thinking for {model}', {
                          model: model?.label ?? baseOf(value),
                        })}
                        className="min-h-11 w-32 shrink-0 sm:min-h-8"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={MODEL_DEFAULT}>
                          {t('webDashboard.settings.modelTiers.default', 'Model default')}
                        </SelectItem>
                        {THINKING_LEVELS.map((level) => (
                          <SelectItem key={level} value={level}>
                            {level}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    {cooling && (
                      <Button variant="outline" size="sm" disabled={disabled} onClick={() => onTryAgain(value)}>
                        {t('webDashboard.settings.modelTiers.tryAgain', 'Try again now')}
                      </Button>
                    )}
                    <DropdownMenu>
                      <DropdownMenuTrigger disabled={disabled} asChild>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="min-h-11 min-w-11 sm:min-h-8 sm:min-w-8"
                          aria-label={t('webDashboard.settings.modelTiers.actions', 'Actions for {model}', {
                            model: model?.label ?? value,
                          })}
                        >
                          <KebabIcon aria-hidden className="size-4" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        {index > 0 && (
                          <DropdownMenuItem onSelect={() => move(index, -1)}>
                            {t('webDashboard.settings.modelTiers.up', 'Move up')}
                          </DropdownMenuItem>
                        )}
                        {index < order.length - 1 && (
                          <DropdownMenuItem onSelect={() => move(index, 1)}>
                            {t('webDashboard.settings.modelTiers.down', 'Move down')}
                          </DropdownMenuItem>
                        )}
                        <DropdownMenuItem onSelect={() => set({ models: order.filter((item) => item !== value) })}>
                          {t('webDashboard.settings.modelTiers.remove', 'Remove')}
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </SettingsRow>
                );
              })}
            </SettingsCard>
          );
        })
      )}
    </SettingsSection>
  );
}
