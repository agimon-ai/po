/**
 * Code-mode access to background model prompt overrides: read-only `prompts` in every session, and the Help-only
 * `promptAdmin` whose writes wait for the person's approval (host writes need the host owner).
 *
 * DESIGN PATTERNS:
 * - Uses only the po-core prompt contract; po-config implements it. The approval card shows the full effective
 *   prompt with the locked part marked, and the write replays only the reviewed text against the hash it read.
 *
 * AVOID:
 * - Writing without an approved call, or returning live objects instead of detached JSON
 */
import { PO_APPROVAL_TEXT_LIMITS, type PoApprovalPolicy } from '@agimon-ai/po-core/approval';
import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import {
  ModelPromptConflictError,
  type ModelPromptMode,
  type ModelPromptScope,
  type ModelPromptService,
} from '@agimon-ai/po-core/modelPrompts';
import type { AuditTrailService } from '@agimon-ai/po-core/serverPlugin';

const HELP_MODE = PO_HELP_WHEN.state['mode'];
const NOTHING_RAN = 'Nothing ran.';
const GUIDE = 'codemode-how-to-prompt-overrides';
export const PROMPT_GATE_WARNING =
  'This changes how Po decides to approve goal completion, allow operations or report lint findings. The locked contract still applies.';

const TYPES = `type PromptSource = 'default' | 'host' | 'workspace' | 'fallback';
interface PromptOverride { mode: 'append' | 'replace'; template: string; baseVersion?: number }
interface PromptStatus { id: string; version: number; description: string; gate?: 'goal' | 'review'; source: 'default' | 'host' | 'workspace'; mode?: 'append' | 'replace'; stale?: boolean; invalid?: string }
interface PromptView extends PromptStatus { variables: string[]; sample: Record<string, string | number | boolean | null | string[]>; defaultTemplate: string; lockedSample: string; host: { hash: string; override?: PromptOverride }; workspace?: { hash: string; override?: PromptOverride }; effective: { text: string; source: PromptSource; revision: string; stale?: boolean; warning?: string }; staleNote?: string }`;

const READ_DECLARATIONS = `${TYPES}
/** Read-only. Background model prompts, their overrides (host wins over workspace) and the locked contract code appends last. */
declare const prompts: {
  /** Every registered prompt and which layer supplies its editable text. */
  list(): Promise<PromptStatus[]>;
  /** The default, the locked sample, both layers, the effective text with sample values, and stale status. */
  read(id: string): Promise<PromptView>;
  /** Check a template against the strict Liquid subset and the prompt's variables. */
  validate(input: { id: string; template: string }): Promise<{ ok: true } | { ok: false; error: string }>;
};`;

const ADMIN_DECLARATIONS = `${TYPES}
/** Help only, main agent only. Each write waits for the person's approval; host writes need the host owner. */
declare const promptAdmin: {
  /** Write one override (or clear it with value null). host is the person's own config and wins; workspace affects only this workspace's sessions. */
  set(input: { scope: 'host' | 'workspace'; id: string; value: { mode: 'append' | 'replace'; template: string } | null }): Promise<PromptStatus>;
  /** Remove one override so the default applies again. */
  reset(input: { scope: 'host' | 'workspace'; id: string }): Promise<PromptStatus>;
};`;

export interface PromptsNamespaceOptions {
  readonly sessionId: string;
  readonly agent: PoHeadlessHostService;
  /** Read per call so a rebound service is used. */
  readonly service: () => ModelPromptService | undefined;
  readonly audit?: () => AuditTrailService | undefined;
}

interface PromptWrite {
  readonly scope: ModelPromptScope;
  readonly id: string;
  readonly value: { readonly mode: ModelPromptMode; readonly template: string } | null;
  readonly expectedHash: string;
  readonly before?: { readonly mode: ModelPromptMode; readonly template: string };
  readonly effective: string;
  readonly locked: string;
  readonly gate?: string;
}

const isObj = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const detach = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

function serviceOf(options: PromptsNamespaceOptions): ModelPromptService {
  const bound = options.service();
  if (!bound) throw new Error('The model prompt service is not available in this session.');
  return bound;
}

/** Read-only prompt status, views and validation, in every session. */
export function createPromptsNamespace(options: PromptsNamespaceOptions): PoCodemodeNamespace {
  return {
    name: 'prompts',
    summary:
      'Read background model prompts (wake checks, summaries, voice, reviews, goal review), their host and workspace overrides, and the locked contract.',
    declarations: READ_DECLARATIONS,
    guide: GUIDE,
    access: { caller: 'any', effect: 'read' },
    bind(run) {
      const live = () => run.signal.throwIfAborted();
      return Object.assign(Object.create(null) as Record<string, unknown>, {
        list: async () => {
          live();
          return detach(await serviceOf(options).list());
        },
        read: async (id: unknown) => {
          live();
          if (typeof id !== 'string') throw new Error('Give a prompt id, such as wake.steering.');
          return detach(await serviceOf(options).read(id));
        },
        validate: async (input: unknown) => {
          live();
          if (!isObj(input) || typeof input.id !== 'string' || typeof input.template !== 'string')
            throw new Error('Give { id, template }.');
          const service = serviceOf(options);
          const view = await service.read(input.id);
          return detach(
            service.validate(
              {
                id: view.id,
                version: view.version,
                description: view.description,
                variables: view.variables,
                sample: view.sample as never,
                defaultTemplate: view.defaultTemplate,
                locked: () => '',
              },
              input.template,
            ),
          );
        },
      });
    },
  };
}

function parseInput(input: unknown, reset: boolean): Pick<PromptWrite, 'scope' | 'id' | 'value'> {
  if (!isObj(input) || (input.scope !== 'host' && input.scope !== 'workspace') || typeof input.id !== 'string')
    throw new Error(`Give { scope: 'host' | 'workspace', id${reset ? '' : ', value'} }. ${NOTHING_RAN}`);
  if (reset) return { scope: input.scope, id: input.id, value: null };
  const value = input.value;
  if (value === null) return { scope: input.scope, id: input.id, value: null };
  if (!isObj(value) || (value.mode !== 'append' && value.mode !== 'replace') || typeof value.template !== 'string')
    throw new Error(`value must be { mode: 'append' | 'replace', template } or null. ${NOTHING_RAN}`);
  return { scope: input.scope, id: input.id, value: { mode: value.mode, template: value.template } };
}

/** Help-only override writes, each approved on a card that shows the full effective prompt. */
export function createPromptAdminNamespace(options: PromptsNamespaceOptions): PoCodemodeNamespace {
  const assertHelp = () => {
    options.agent.assertActive();
    if (options.agent.context.selection.state?.['mode']?.includes(HELP_MODE) !== true)
      throw new Error(`promptAdmin needs Help mode. ${NOTHING_RAN}`);
  };
  const writable = () => {
    const service = serviceOf(options);
    if (!service.writable) throw new Error(`This host cannot write config files. ${NOTHING_RAN}`);
    return service;
  };
  const resolveWrite =
    (reset: boolean) =>
    async (args: readonly unknown[]): Promise<PromptWrite[]> => {
      assertHelp();
      if (args.length !== 1) throw new Error(`Give one change. ${NOTHING_RAN}`);
      const parsed = parseInput(args[0], reset);
      const service = writable();
      const view = await service.read(parsed.id);
      const layer = parsed.scope === 'host' ? view.host : view.workspace;
      if (!layer) throw new Error(`This session has no workspace config. ${NOTHING_RAN}`);
      if (parsed.value) {
        const definition = {
          id: view.id,
          version: view.version,
          description: view.description,
          variables: view.variables,
          sample: view.sample as never,
          defaultTemplate: view.defaultTemplate,
          locked: () => view.lockedSample,
        };
        const checked = service.validate(definition, parsed.value.template);
        if (!checked.ok) throw new Error(`${checked.error} ${NOTHING_RAN}`);
      } else if (!layer.override)
        throw new Error(`There is no ${parsed.scope} override for ${parsed.id}. ${NOTHING_RAN}`);
      // The template source that wins after this change: host first, then workspace, then the default.
      const hostAfter = parsed.scope === 'host' ? parsed.value : view.host.override;
      const workspaceAfter = parsed.scope === 'workspace' ? parsed.value : view.workspace?.override;
      const winner = hostAfter ?? workspaceAfter ?? undefined;
      const editable = !winner
        ? view.defaultTemplate
        : winner.mode === 'replace'
          ? winner.template
          : `${view.defaultTemplate.trimEnd()}\n\n${winner.template}`;
      const effective = `${editable.trimEnd()}\n\n${view.lockedSample}`;
      assertHelp();
      return [
        {
          ...parsed,
          expectedHash: layer.hash,
          ...(layer.override ? { before: { mode: layer.override.mode, template: layer.override.template } } : {}),
          effective,
          locked: view.lockedSample,
          ...(view.gate ? { gate: view.gate } : {}),
        },
      ];
    };
  const describe = async (input: unknown, context?: { arguments?: readonly unknown[] }) => {
    const write = (context?.arguments ?? [input])[0] as PromptWrite;
    assertHelp();
    const marked = write.effective.endsWith(write.locked)
      ? `${write.effective.slice(0, write.effective.length - write.locked.length)}--- Locked by Po (always last) ---\n${write.locked}`
      : write.effective;
    const show = (value: PromptWrite['before'] | null) =>
      value ? `${value.mode}: ${value.template}` : 'None (default)';
    const affects =
      write.scope === 'host'
        ? 'Every session on this host. The host override wins over any workspace override.'
        : 'Only sessions in this workspace, unless a host override for this prompt exists.';
    return {
      source: 'Model prompts',
      // safety-cap: approval dialog title bound
      title: `${write.value ? 'Change' : 'Reset'} the ${write.id} prompt (${write.scope})`.slice(
        0,
        PO_APPROVAL_TEXT_LIMITS.title,
      ),
      summary: [write.gate ? PROMPT_GATE_WARNING : '', 'If the config changed since it was read, nothing is saved.']
        .filter(Boolean)
        .join(' '),
      content: marked,
      details: [
        // safety-cap: approval dialog detail value bound
        { label: 'Before', value: show(write.before).slice(0, PO_APPROVAL_TEXT_LIMITS.value) },
        // safety-cap: approval dialog detail value bound
        { label: 'After', value: show(write.value).slice(0, PO_APPROVAL_TEXT_LIMITS.value) },
        { label: 'Affects', value: affects },
      ],
    };
  };
  const policy = (reset: boolean): PoApprovalPolicy => ({
    requirement: 'human',
    // Host writes change the person's own config for every session; the owner approves them.
    ownerOnly: true,
    resolve: resolveWrite(reset),
    describe,
  });
  return {
    name: 'promptAdmin',
    summary:
      "Help only, in any session. Change or reset a background model prompt override in the person's host config or this workspace's config after approval.",
    declarations: ADMIN_DECLARATIONS,
    guide: GUIDE,
    when: PO_HELP_WHEN,
    access: { caller: 'main', effect: 'write' },
    // Owner-only for every call: host writes need it, and workspace writes edit a committed file too.
    approval: { set: policy(false), reset: policy(true) },
    bind(run) {
      if (run.sessionId !== options.sessionId) throw new Error('Prompt administration belongs to another session.');
      const assertAvailable = () => {
        run.signal.throwIfAborted();
        assertHelp();
        if (run.caller !== 'main') throw new Error('Only the main agent may use promptAdmin.');
      };
      const commit = async (input: unknown) => {
        assertAvailable();
        if (!run.approvedCall)
          throw new Error(`Prompt overrides change only after the person approves. ${NOTHING_RAN}`);
        const write = input as PromptWrite;
        if (!isObj(write) || typeof write.id !== 'string' || typeof write.expectedHash !== 'string')
          throw new Error(`Give the reviewed prompt change. ${NOTHING_RAN}`);
        const service = writable();
        try {
          await service.write(write.scope, write.id, write.value, write.expectedHash);
        } catch (error) {
          if (error instanceof ModelPromptConflictError)
            throw new Error(`Read again and propose again. ${NOTHING_RAN}`);
          throw error;
        }
        await options
          .audit?.()
          ?.recordCommitted({
            resource: { kind: 'prompt-override', id: write.id, scope: write.scope },
            action: write.value ? 'update' : 'delete',
            producer: 'po-wake/promptAdmin',
          })
          .catch(() => undefined);
        const status = (await service.list()).find((entry) => entry.id === write.id);
        return detach(status ?? { id: write.id });
      };
      return Object.assign(Object.create(null) as Record<string, unknown>, { set: commit, reset: commit });
    },
  };
}

/** Registers both namespaces; the registry turns promptAdmin on only while Help mode matches and the host can write. */
export function registerPrompts(
  options: PromptsNamespaceOptions,
  register: (namespace: PoCodemodeNamespace) => { dispose(): void },
): () => void {
  const read = register(createPromptsNamespace(options));
  const admin = options.service()?.writable === false ? undefined : register(createPromptAdminNamespace(options));
  return () => {
    read.dispose();
    admin?.dispose();
  };
}
