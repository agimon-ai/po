/**
 * Code-mode access to the host's background model tiers: read-only `modelTiers` in every session, and the
 * Help-only `modelTierAdmin` whose writes wait for host owner approval.
 *
 * DESIGN PATTERNS:
 * - The approval card shows every tier before and after; the write replays only the reviewed tiers and fails
 *   when the saved tiers changed since the review.
 *
 * AVOID:
 * - Writing tiers without an approved call, or returning live objects instead of detached JSON
 */
import { PO_APPROVAL_TEXT_LIMITS, type PoApprovalPolicy } from '@agimon-ai/po-core/approval';
import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { formatMessage } from '@agimon-ai/po-core/locale';
import type { ModelTier, ModelTierService, ModelTiersConfig } from '@agimon-ai/po-core/modelTiers';

const HELP_MODE = PO_HELP_WHEN.state['mode'];
const NOTHING_RAN = 'Nothing ran.';
const TIERS = ['fast', 'standard', 'strong'] as const;
const THINKING = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
const MAX_MODELS = 8;
const MODEL_REF = /^[^/\s]+\/[^\s]+$/u;

const TYPES = `type ModelTier = 'fast' | 'standard' | 'strong';
type Thinking = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
interface ModelTiers { fast: { models: string[]; thinking?: Thinking }; standard: { models: string[]; thinking?: Thinking }; strong: { models: string[]; thinking?: Thinking } }
interface ModelHealthEntry { key: string; scope: 'provider' | 'model'; kind: 'auth' | 'billing' | 'rate_limit' | 'unavailable' | 'transient'; until: number; error: string }`;

const READ_DECLARATIONS = `${TYPES}
/** Read-only. Host model tiers background plugins fall back to, and which models Po is skipping after a failure. */
declare const modelTiers: {
  /** The host's tiers, lowest first. An empty tier is skipped. */
  tiers(): Promise<ModelTiers>;
  /** Models and providers cooling down after a failure (no credit, sign-in, rate limit, outage), with retry time in epoch ms. */
  health(): Promise<{ now: number; entries: ModelHealthEntry[] }>;
  /** The models a plugin would try, in order: own models, then the tier and higher tiers, then the session model. Cooling models are listed under skipped. */
  explain(input: { consumer: string; tier: ModelTier; own?: string[]; exclusive?: boolean; session?: 'last' | 'never' }): Promise<{ choices: { model: string; thinking?: Thinking; source: { kind: 'own' } | { kind: 'tier'; tier: ModelTier } | { kind: 'session' } }[]; skipped: { model: string; kind: string; until: number }[] }>;
};`;

const ADMIN_DECLARATIONS = `${TYPES}
/** Help only. read() is open to the main agent; set() replaces every tier after the host owner approves. */
declare const modelTierAdmin: {
  read(): Promise<ModelTiers>;
  /** Replace the host's tiers. A tier left out becomes empty. Up to 8 unique provider/id models per tier, each optionally suffixed :level. */
  set(input: { tiers: Partial<ModelTiers> }): Promise<ModelTiers>;
};`;

export interface ModelTiersNamespaceOptions {
  readonly sessionId: string;
  readonly agent: PoHeadlessHostService;
  /** The session's tier service, read per call so a rebound service is used. */
  readonly service: () => Pick<ModelTierService, 'tiers' | 'resolve' | 'health'> | undefined;
  /** The host's tier store; absent on hosts that keep no tiers. */
  readonly store: () =>
    | { read(): Promise<ModelTiersConfig | undefined>; write(tiers: ModelTiersConfig): Promise<void> }
    | undefined;
  readonly translate?: (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string;
}

type Tiers = Record<ModelTier, { models: string[]; thinking?: (typeof THINKING)[number] }>;

const isObj = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Every tier present, so two snapshots compare by value. */
export function normalizeTiers(tiers: ModelTiersConfig | undefined): Tiers {
  const out = {} as Tiers;
  for (const tier of TIERS) {
    const entry = tiers?.[tier];
    out[tier] = { models: [...(entry?.models ?? [])], ...(entry?.thinking ? { thinking: entry.thinking } : {}) };
  }
  return out;
}

const baseOf = (model: string) => {
  const colon = model.lastIndexOf(':');
  return colon > 0 && (THINKING as readonly string[]).includes(model.slice(colon + 1)) ? model.slice(0, colon) : model;
};

/** Parse set() input, or throw naming the problem. */
export function parseTiers(input: unknown): Tiers {
  if (!isObj(input) || !isObj(input.tiers) || Object.keys(input).some((key) => key !== 'tiers'))
    throw new Error(`Give { tiers: { fast?, standard?, strong? } }. ${NOTHING_RAN}`);
  const unknown = Object.keys(input.tiers).filter((key) => !(TIERS as readonly string[]).includes(key));
  if (unknown.length) throw new Error(`Unknown tiers: ${unknown.join(', ')}. ${NOTHING_RAN}`);
  const out = normalizeTiers(undefined);
  for (const tier of TIERS) {
    const entry = input.tiers[tier];
    if (entry === undefined) continue;
    if (!isObj(entry) || !Array.isArray(entry.models) || !entry.models.every((model) => typeof model === 'string'))
      throw new Error(`${tier}.models must be a list of provider/id models. ${NOTHING_RAN}`);
    const models = (entry.models as string[]).map((model) => model.trim());
    if (models.length > MAX_MODELS) throw new Error(`${tier} lists at most ${MAX_MODELS} models. ${NOTHING_RAN}`);
    if (new Set(models).size !== models.length) throw new Error(`${tier} lists a model twice. ${NOTHING_RAN}`);
    if (models.some((model) => !MODEL_REF.test(baseOf(model))))
      throw new Error(`${tier}.models must be provider/id models. ${NOTHING_RAN}`);
    const thinking = entry.thinking;
    if (thinking !== undefined && (typeof thinking !== 'string' || !(THINKING as readonly string[]).includes(thinking)))
      throw new Error(`${tier}.thinking must be one of ${THINKING.join(', ')}. ${NOTHING_RAN}`);
    out[tier] = { models, ...(thinking ? { thinking: thinking as Tiers[ModelTier]['thinking'] } : {}) };
  }
  return out;
}

interface TiersWrite {
  readonly tiers: Tiers;
  readonly expected: Tiers;
}

const detach = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** Read-only tiers, health and explain, in every session. */
export function createModelTiersNamespace(options: ModelTiersNamespaceOptions): PoCodemodeNamespace {
  const service = () => {
    const bound = options.service();
    if (!bound) throw new Error('Model tiers are not available on this host.');
    return bound;
  };
  return {
    name: 'modelTiers',
    summary:
      'Read the host model tiers background plugins fall back to, which models are cooling down after a failure, and the exact order a plugin would try.',
    declarations: READ_DECLARATIONS,
    guide: 'codemode-how-to-model-tiers',
    access: { caller: 'any', effect: 'read' },
    bind(run) {
      if (run.sessionId !== options.sessionId) throw new Error('Model tiers belong to another session.');
      const live = () => {
        run.signal.throwIfAborted();
        options.agent.assertActive();
      };
      return Object.assign(Object.create(null) as Record<string, unknown>, {
        tiers: async () => {
          live();
          return detach(normalizeTiers(await service().tiers()));
        },
        health: async () => {
          live();
          return detach(service().health());
        },
        explain: async (input: unknown) => {
          live();
          if (
            !isObj(input) ||
            typeof input.consumer !== 'string' ||
            !(TIERS as readonly string[]).includes(String(input.tier))
          )
            throw new Error('Give { consumer, tier: "fast" | "standard" | "strong", own?, exclusive?, session? }.');
          const own = Array.isArray(input.own)
            ? input.own.filter((model): model is string => typeof model === 'string')
            : [];
          const result = await service().resolve({
            consumer: input.consumer,
            tier: input.tier as ModelTier,
            own,
            ...(input.exclusive === true ? { exclusive: true } : {}),
            ...(input.session === 'never' ? { session: 'never' as const } : {}),
            signal: run.signal,
          });
          return detach(result);
        },
      });
    },
  };
}

/** Help-only tier writes, each approved by the host owner on a card that shows every tier before and after. */
export function createModelTierAdminNamespace(options: ModelTiersNamespaceOptions): PoCodemodeNamespace {
  const t = options.translate ?? ((_key, fallback, vars) => formatMessage(fallback, vars));
  const assertHelp = () => {
    options.agent.assertActive();
    if (options.agent.context.selection.state?.['mode']?.includes(HELP_MODE) !== true)
      throw new Error(`modelTierAdmin needs Help mode. ${NOTHING_RAN}`);
  };
  const store = () => {
    const bound = options.store();
    if (!bound) throw new Error(`This host keeps no model tiers. ${NOTHING_RAN}`);
    return bound;
  };
  const show = (tier: Tiers[ModelTier]) =>
    // safety-cap: approval dialog detail value bound
    (tier.models.length ? tier.models.join(', ') : t('modelTiers.approval.empty', 'None')) +
    (tier.thinking ? ` (${tier.thinking})` : '');
  const set: PoApprovalPolicy = {
    requirement: 'human',
    ownerOnly: true,
    resolve: async (args) => {
      assertHelp();
      if (args.length !== 1) throw new Error(`Give one change. ${NOTHING_RAN}`);
      const tiers = parseTiers(args[0]);
      const expected = normalizeTiers(await store().read());
      assertHelp();
      const write: TiersWrite = { tiers, expected };
      return [write];
    },
    describe: async (input, context) => {
      const { tiers, expected } = (context?.arguments ?? [input])[0] as TiersWrite;
      assertHelp();
      return {
        source: t('modelTiers.approval.source', 'Model tiers'),
        // safety-cap: approval dialog title bound
        title: t('modelTiers.approval.title', 'Background model tiers for this host').slice(
          0,
          PO_APPROVAL_TEXT_LIMITS.title,
        ),
        summary: t(
          'modelTiers.approval.summary',
          'Background work on every session of this host falls back to these models after its own. Your chat model does not change. If the tiers changed since they were read, nothing is saved.',
        ),
        details: TIERS.map((tier) => ({
          label: t(`modelTiers.approval.${tier}`, tier[0]!.toUpperCase() + tier.slice(1)),
          // safety-cap: approval dialog detail value bound
          value: `${show(expected[tier])} → ${show(tiers[tier])}`.slice(0, PO_APPROVAL_TEXT_LIMITS.value),
        })),
      };
    },
  };
  return {
    name: 'modelTierAdmin',
    summary:
      'Help only, in any session. Read and replace the host-wide background model tiers (fast, standard, strong) after host-owner approval.',
    declarations: ADMIN_DECLARATIONS,
    guide: 'codemode-how-to-model-tiers',
    when: PO_HELP_WHEN,
    access: { caller: 'main', effect: 'write', members: { read: { effect: 'read' } } },
    approval: { set },
    bind(run) {
      if (run.sessionId !== options.sessionId) throw new Error('Model tier administration belongs to another session.');
      const assertAvailable = () => {
        run.signal.throwIfAborted();
        assertHelp();
        if (run.caller !== 'main') throw new Error('Only the main agent may use modelTierAdmin.');
      };
      return Object.assign(Object.create(null) as Record<string, unknown>, {
        read: async () => {
          assertAvailable();
          return detach(normalizeTiers(await store().read()));
        },
        set: async (input: unknown) => {
          assertAvailable();
          if (!run.approvedCall) throw new Error(`Model tiers change only after the owner approves. ${NOTHING_RAN}`);
          const write = input as TiersWrite;
          if (!isObj(write) || !isObj(write.tiers) || !isObj(write.expected))
            throw new Error(`Give the reviewed tier change. ${NOTHING_RAN}`);
          const current = normalizeTiers(await store().read());
          if (JSON.stringify(current) !== JSON.stringify(normalizeTiers(write.expected)))
            throw new Error(`The model tiers changed since the review. Read again and propose again. ${NOTHING_RAN}`);
          assertAvailable();
          await store().write(write.tiers);
          return detach(write.tiers);
        },
      });
    },
  };
}

/** Registers both namespaces; the registry turns modelTierAdmin on only while Help mode matches. */
export function registerModelTiers(
  options: ModelTiersNamespaceOptions,
  register: (namespace: PoCodemodeNamespace) => { dispose(): void },
): () => void {
  const read = register(createModelTiersNamespace(options));
  const admin = register(createModelTierAdminNamespace(options));
  return () => {
    read.dispose();
    admin.dispose();
  };
}
