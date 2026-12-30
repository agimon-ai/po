import {
  isRetryableModelFailure,
  resolveAvailableModelCandidate,
  splitKnownThinkingSuffix,
  THINKING_LEVELS,
  type ThinkingLevel,
} from '@agimon-ai/po-agent/modelFallback';
import type { ReviewModelCandidate } from '@agimon-ai/po-config';
import type { PoHeadlessTool } from '@agimon-ai/po-core/headless';
import { ModelPromptUnavailableError } from '@agimon-ai/po-core/modelPrompts';
import { isModelTierName, type ModelChoiceTier } from '@agimon-ai/po-core/modelTiers';
import { BACKGROUND_CONTEXT, type FileSystem, getOrThrow, withAbortSignal } from '@agimon-ai/po-core/platform';
import type {
  ReviewFinding,
  ReviewGoalRevision,
  ReviewImage,
  ReviewMatchedRule,
  ReviewMatchRequest,
  ReviewMatchResult,
  ReviewModelAttempt,
  ReviewRequest,
  ReviewResult,
  ReviewRule,
} from '@agimon-ai/po-core/review';
import { computeReviewDigest } from '@agimon-ai/po-core/review';
import { trimToolText } from '@agimon-ai/po-core/toolOutput';
import { minimatch } from 'minimatch';

import { StoryAttemptFallbackError } from '../../dataTypes/storyReviewErrors';
import { clampReviewTimeout } from '../../schemas/packageConfig';
import { REVIEW_TOOLS, type ConfiguredReviewRule, type ReviewTool } from '../reviewsConfig/type';
import { createReviewSemaphore } from '../reviewSemaphore';
import { historyTools, readHistory } from './history';
import { linkedSources, recoverArticle } from './linkedArticle';
import { reviewPromptRequest, type ReviewPromptContext } from './prompts';
import { reviewStory } from './story';
import type {
  ActiveReviewRule,
  ReviewProviderAuthorization,
  ReviewService,
  ReviewServiceOptions,
  WebReadDiagnostic,
} from './type';

export type { ActiveReviewRule, ReviewProviderAuthorization, ReviewService, ReviewServiceOptions } from './type';

const MAX_TEXT = 64 * 1024;
const MAX_STRUCTURE = 16 * 1024;
const MAX_FACT = 2048;
const MAX_FACTS = 32;
const MAX_IMAGES = 4;
const MAX_IMAGE_CHARS = 7 * 1024 * 1024;
const MAX_INLINE_RULES = 16;
const MAX_PROSE = 4000;
const MAX_FINDINGS = 20;
const MAX_MESSAGE = 500;
const MAX_TOOL_OUTPUT = 8000;
const DEFAULT_TOOL_CALLS = 8;
const MAX_ATTEMPTS = 3;
const SESSION_CONCURRENCY = 2;
const RESULT_TOOL = 'return_result';
const ID = /^[\w.-]{1,128}$/u;
const FACT_KEY = /^[\w.-]{1,64}$/u;
const MODEL = /^[^/\s]+(?:\/\S+)?$/u;
const CORRELATION_ID = /^[\w.:-]{1,128}$/u;
const PROMPT_LIMITS = {
  resultTool: RESULT_TOOL,
  maxFindings: MAX_FINDINGS,
  maxMessage: MAX_MESSAGE,
  maxReads: DEFAULT_TOOL_CALLS,
};

function bounded(value: unknown, limit: number, label: string): string {
  if (typeof value !== 'string' || value.length > limit)
    throw new TypeError(`Review ${label} must be text of at most ${limit} characters.`);
  return value;
}

function optional(value: unknown, limit: number, label: string): string | undefined {
  return value === undefined ? undefined : bounded(value, limit, label);
}

function pattern(value: unknown, regex: RegExp, label: string): string {
  if (typeof value !== 'string' || !regex.test(value)) throw new TypeError(`Review ${label} is invalid.`);
  return value;
}

function checkedRule(input: ReviewRule): ReviewRule {
  const severity = input?.severity;
  if (severity !== 'error' && severity !== 'warn' && severity !== 'human')
    throw new TypeError('Review rule severity must be error, warn or human.');
  if (input.unavailable !== undefined && (input.unavailable !== 'block' || severity !== 'error'))
    throw new TypeError('Review rule unavailable must be block, on error rules only.');
  if (
    input.escalateAfter !== undefined &&
    (severity !== 'error' ||
      typeof input.escalateAfter !== 'number' ||
      !Number.isInteger(input.escalateAfter) ||
      input.escalateAfter < 1 ||
      input.escalateAfter > 10)
  ) {
    throw new TypeError('Review rule escalateAfter must be an integer 1..10 on error rules only.');
  }
  return {
    id: pattern(input.id, ID, 'rule id'),
    severity,
    ...(input.unavailable === undefined ? {} : { unavailable: 'block' as const }),
    ...(input.escalateAfter === undefined ? {} : { escalateAfter: input.escalateAfter }),
    prose: bounded(input.prose, MAX_PROSE, 'rule prose'),
    ...(input.model === undefined ? {} : { model: pattern(input.model, MODEL, 'rule model') }),
  };
}

function checkedMatchRequest(input: ReviewMatchRequest): ReviewMatchRequest {
  if (input.phase !== 'before' && input.phase !== 'after') throw new TypeError('Review phase must be before or after.');
  const entries = Object.entries(input.facts ?? {});
  if (entries.length > MAX_FACTS) throw new TypeError(`Review takes at most ${MAX_FACTS} facts.`);
  const facts: Record<string, string> = Object.create(null);
  for (const [key, value] of entries) facts[pattern(key, FACT_KEY, 'fact name')] = bounded(value, MAX_FACT, key);
  const rules = input.rules;
  if (rules !== undefined && (!Array.isArray(rules) || rules.length > MAX_INLINE_RULES))
    throw new TypeError(`Review takes at most ${MAX_INLINE_RULES} inline rules.`);
  return {
    subject: pattern(input.subject, ID, 'subject'),
    phase: input.phase,
    facts,
    ...(rules === undefined ? {} : { rules: rules.map(checkedRule) }),
  };
}

function invalidTier(): never {
  throw new TypeError('Review tier must be fast, standard or strong.');
}

function checkedRequest(input: ReviewRequest): ReviewRequest {
  const base = checkedMatchRequest(input);
  if (input.strict !== undefined && typeof input.strict !== 'boolean')
    throw new TypeError('Review strict must be boolean.');
  const story = input.findingFormat === 'story-annotated';
  if (story && (input.pinModels !== true || input.ruleScope !== 'inline-only' || input.tools !== 'none'))
    throw new TypeError('Story review requires pinned inline rules with tools disabled.');
  if (input.models !== undefined && (!Array.isArray(input.models) || input.models.length > MAX_ATTEMPTS))
    throw new TypeError('Invalid review model chain.');
  if (input.maxOutputTokens !== undefined && !Number.isFinite(input.maxOutputTokens))
    throw new TypeError('Invalid review output budget.');
  const maxImages = input.maxImages ?? MAX_IMAGES;
  if (!Number.isInteger(maxImages) || maxImages < 0 || maxImages > (story ? 8 : MAX_IMAGES))
    throw new TypeError('Invalid review image budget.');
  const images = input.content?.images;
  if (images !== undefined && (!Array.isArray(images) || images.length > maxImages))
    throw new TypeError(`Review takes at most ${maxImages} images.`);
  const inserted = optional(input.content?.inserted, MAX_TEXT, 'inserted text');
  const structure = optional(input.content?.structure, MAX_STRUCTURE, 'structure');
  const correlationId =
    input.correlationId === undefined ? undefined : pattern(input.correlationId, CORRELATION_ID, 'correlationId');
  return {
    ...base,
    models: input.models?.map((model) => pattern(model, MODEL, 'model')),
    pinModels: input.pinModels,
    ...(input.tier === undefined
      ? {}
      : { tier: ['fast', 'standard', 'strong'].includes(input.tier) ? input.tier : invalidTier() }),
    tools: input.tools,
    ruleScope: input.ruleScope,
    findingFormat: input.findingFormat,
    beforeAttempt: input.beforeAttempt,
    onAttemptLifecycle: input.onAttemptLifecycle,
    maxOutputTokens: input.maxOutputTokens,
    ...(input.strict ? { strict: true } : {}),
    content: {
      text: bounded(input.content?.text, MAX_TEXT, 'text'),
      ...(inserted === undefined ? {} : { inserted }),
      ...(structure === undefined ? {} : { structure }),
      ...(images === undefined
        ? {}
        : {
            images: images.map((image): ReviewImage => ({
              data: bounded(image?.data, MAX_IMAGE_CHARS, 'image'),
              mimeType: bounded(image?.mimeType, 64, 'image type'),
            })),
          }),
    },
    ...(input.model === undefined ? {} : { model: pattern(input.model, MODEL, 'model') }),
    ...(correlationId === undefined ? {} : { correlationId }),
  };
}

const list = <T>(value: T | readonly T[]): readonly T[] => (Array.isArray(value) ? value : [value as T]);

function factMatches(glob: string, value: string): boolean {
  return (
    glob === '*' || glob.toLowerCase() === value.toLowerCase() || minimatch(value, glob, { nocase: true, dot: true })
  );
}

export function reviewRuleMatches(
  rule: ConfiguredReviewRule,
  request: Pick<ReviewMatchRequest, 'subject' | 'facts'>,
): boolean {
  if (rule.match.subject !== request.subject) return false;
  return Object.entries(rule.match.facts ?? {}).every(([key, globs]) => {
    const value = Object.hasOwn(request.facts, key) ? request.facts[key] : undefined;
    return value !== undefined && list(globs).some((glob) => factMatches(glob, value));
  });
}

/** Goal decisions are decided by a 0 to 10 score, not by finding severity. */
const GOAL_SCORED_SUBJECTS: readonly string[] = ['goal.complete', 'goal.block', 'goal.resume'];

/** Exported for tests that check every locked output example against the real validator. */
export function historyResultError(
  args: unknown,
  active: readonly ActiveReviewRule[],
  scored: boolean,
): string | undefined {
  if (
    !args ||
    typeof args !== 'object' ||
    Array.isArray(args) ||
    !('findings' in args) ||
    !Array.isArray(args.findings) ||
    args.findings.length > MAX_FINDINGS
  )
    return `Expected a findings array with at most ${MAX_FINDINGS} entries.`;
  if (
    scored &&
    (!('certainty' in args) ||
      typeof args.certainty !== 'number' ||
      !Number.isInteger(args.certainty) ||
      args.certainty < 0 ||
      args.certainty > 10)
  )
    return 'Return certainty as an integer from 0 to 10.';
  if (Object.keys(args).length !== (scored ? 2 : 1)) return 'Unexpected result fields.';
  for (const item of args.findings as unknown[]) {
    if (
      !item ||
      typeof item !== 'object' ||
      Array.isArray(item) ||
      Object.keys(item).length !== 2 ||
      !('ruleId' in item) ||
      !active.some((rule) => rule.id === item.ruleId) ||
      !('message' in item) ||
      typeof item.message !== 'string' ||
      !item.message.trim() ||
      item.message.length > MAX_MESSAGE
    )
      return `Each finding needs only an active ruleId and a nonempty message of at most ${MAX_MESSAGE} characters.`;
  }
  return undefined;
}

function resultSchema(ids: readonly string[], scored: boolean): PoHeadlessTool['parameters'] {
  return {
    type: 'object',
    additionalProperties: false,
    required: scored ? ['findings', 'certainty'] : ['findings'],
    properties: {
      ...(scored ? { certainty: { type: 'integer', minimum: 0, maximum: 10 } } : {}),
      findings: {
        type: 'array',
        maxItems: MAX_FINDINGS,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['ruleId', 'message'],
          properties: {
            ruleId: { type: 'string', enum: [...ids] },
            message: { type: 'string', minLength: 1, maxLength: MAX_MESSAGE },
          },
        },
      },
    },
  } as unknown as PoHeadlessTool['parameters'];
}

const oneString = (name: string, description: string): PoHeadlessTool['parameters'] =>
  ({
    type: 'object',
    additionalProperties: false,
    required: [name],
    properties: { [name]: { type: 'string', maxLength: 2048, description } },
  }) as unknown as PoHeadlessTool['parameters'];

const historyParameters = (field?: string) =>
  ({
    type: 'object',
    additionalProperties: false,
    required: field ? [field] : [],
    properties: {
      offset: { type: 'integer', minimum: 0 },
      ...(field === 'query'
        ? { query: { type: 'string', maxLength: 256 } }
        : field
          ? { index: { type: 'integer', minimum: 0 } }
          : {}),
    },
  }) as unknown as PoHeadlessTool['parameters'];
const HISTORY_TOOLS = {
  history_search: {
    description:
      'Search redacted history for literal query. Offset is a row index, newest first. Use inspectOffset to jump to long matches after inspecting offset zero.',
    parameters: historyParameters('query'),
  },
  history_page: {
    description: 'List nearby rows from offset, newest first. Follow next for older rows.',
    parameters: historyParameters(),
  },
  history_inspect: {
    description:
      'Read a row by index, including original paired input and output. Start at offset 0; advance character offset by 2400 for more.',
    parameters: historyParameters('index'),
  },
};
const READ_TOOLS = {
  web_search: { description: 'Search the public web.', parameters: oneString('query', 'Search query.') },
  web_open: { description: 'Open a public http(s) URL as text.', parameters: oneString('url', 'Public URL.') },
  read_doc: {
    description: 'Read a workspace file by path, or a public http(s) URL, as text.',
    parameters: oneString('path', 'Workspace-relative path or public URL.'),
  },
  bash: {
    description: 'Search workspace Markdown with a read-only Bash command. Supply a literal topic, not shell syntax.',
    parameters: oneString('query', 'Words to find in workspace documentation.'),
  },
  browser: {
    description: 'Read a fresh snapshot of the reviewed page only. Cannot navigate or interact.',
    parameters: oneString('search', 'Filter by text, or use an empty string for the page.'),
  },
} as const;

type ToolRead = { output: string; status?: 'unavailable' };
type Evidence = { tool: string; input: unknown } & ToolRead;

// Some providers report a failed command in a successful text envelope. Match the error header, not article prose.
function webFailure(output: string): WebReadDiagnostic['reason'] | undefined {
  if (!output.trim() || output.trim() === 'Web search returned no results.') return 'empty';
  if (/^\s*Internal Error(?:\s*\([^\r\n]*\))?[ \t]*(?:\r?\n|$)/iu.test(output)) return 'internal_error';
  return undefined;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function createWorkspaceReadDoc(fs: FileSystem, cwd: string): (target: string, signal: AbortSignal) => Promise<string> {
  return async (target, signal) => {
    signal.throwIfAborted();
    if (target.startsWith('/') || target.includes('\0') || target.includes('..')) {
      throw new Error('Only relative paths inside the workspace are allowed.');
    }
    const ctx = BACKGROUND_CONTEXT;
    const canonicalRootRes = await fs.canonicalPath(cwd, ctx);
    if (!canonicalRootRes.ok) throw new Error('Workspace root is unavailable.');
    const root = canonicalRootRes.value.replace(/\/+$/u, '');
    const candidate = `${root}/${target.replace(/^\.\//u, '')}`;
    const canonicalFileRes = await fs.canonicalPath(candidate, ctx);
    if (!canonicalFileRes.ok) throw new Error(`File not found: ${target}`);
    const resolved = canonicalFileRes.value;
    if (resolved !== root && !resolved.startsWith(`${root}/`)) {
      throw new Error('Path escapes the workspace root.');
    }
    const read = await fs.readTextFile(resolved, ctx);
    if (!read.ok) throw new Error(`Failed to read ${target}: ${read.error.message}`);
    return read.value;
  };
}

function collectMatches(
  configRules: Readonly<Record<string, ConfiguredReviewRule>>,
  request: ReviewMatchRequest,
): {
  readonly active: readonly ActiveReviewRule[];
  readonly matchedRules: readonly ReviewMatchedRule[];
  readonly rendered: boolean;
} {
  const inline = request.rules ?? [];
  for (const rule of inline) {
    if (Object.hasOwn(configRules, rule.id)) {
      throw new TypeError(`Inline rule ${rule.id} would replace a configured rule; use another id.`);
    }
  }
  const matched = Object.entries(configRules).filter(([, rule]) => reviewRuleMatches(rule, request));
  const rendered = request.phase === 'before' && matched.some(([, rule]) => rule.after !== undefined);
  const active: ActiveReviewRule[] = [];
  const matchedRules: ReviewMatchedRule[] = [];

  for (const rule of inline) {
    active.push({
      id: rule.id,
      prose: rule.prose,
      severity: rule.severity,
      block: rule.unavailable === 'block',
      ...(rule.escalateAfter === undefined ? {} : { escalateAfter: rule.escalateAfter }),
      ...(rule.model === undefined ? {} : { model: rule.model }),
    });
    matchedRules.push({
      id: rule.id,
      severity: rule.severity,
      phase: request.phase,
      ...(rule.unavailable === undefined ? {} : { unavailable: rule.unavailable }),
      ...(rule.escalateAfter === undefined ? {} : { escalateAfter: rule.escalateAfter }),
      prose: rule.prose,
      ...(rule.model === undefined ? {} : { model: rule.model }),
      source: 'inline',
    });
  }

  for (const [id, rule] of matched) {
    const prose = request.phase === 'before' ? rule.before : rule.after;
    if (prose === undefined) continue;
    active.push({
      id,
      prose,
      severity: rule.severity,
      block: rule.severity === 'error' && rule.unavailable === 'block',
      ...(rule.escalateAfter === undefined ? {} : { escalateAfter: rule.escalateAfter }),
      ...(rule.model === undefined ? {} : { model: rule.model }),
      ...(rule.tools === undefined ? {} : { tools: rule.tools }),
      ...(rule.maxToolCalls === undefined ? {} : { maxToolCalls: rule.maxToolCalls }),
      ...(rule.openLinkedSources === undefined ? {} : { openLinkedSources: rule.openLinkedSources }),
    });
    matchedRules.push({
      id,
      severity: rule.severity,
      phase: request.phase,
      ...(rule.unavailable === undefined ? {} : { unavailable: rule.unavailable }),
      ...(rule.escalateAfter === undefined ? {} : { escalateAfter: rule.escalateAfter }),
      prose,
      ...(rule.model === undefined ? {} : { model: rule.model }),
      source: 'config',
    });
  }
  return { active, matchedRules, rendered };
}

/** Reviews content against data-only review rules and any inline rules, on the first model that can answer. */
export function createReviewService(options: ReviewServiceOptions): ReviewService {
  const { execution } = options;
  const semaphore = createReviewSemaphore(SESSION_CONCURRENCY);
  const readDoc =
    options.readDoc ?? (options.fs !== undefined ? createWorkspaceReadDoc(options.fs, execution.cwd) : undefined);

  const reference = (model: { provider: string; id: string } | undefined) =>
    model ? `${model.provider}/${model.id}` : undefined;

  const webAvailable = async (signal: AbortSignal): Promise<boolean> => {
    try {
      const service = options.webSearch?.();
      return !!service && !!options.runEffect && (await options.runEffect(service.available, signal));
    } catch {
      signal.throwIfAborted();
      options.onWebReadDiagnostic?.({ tool: 'web_search', reason: 'unavailable' });
      return false;
    }
  };

  const readTools = async (active: readonly ActiveReviewRule[], pageId: string | undefined, signal: AbortSignal) => {
    const lists = active.flatMap((rule) => (rule.tools ? [rule.tools] : []));
    const allowed = lists.length
      ? REVIEW_TOOLS.filter((name) => lists.every((list) => list.includes(name)))
      : (['web_search', 'web_open', 'read_doc'] as const);
    const web = allowed.some((name) => name === 'web_open' || name === 'web_search') && (await webAvailable(signal));
    return allowed.filter((name) => {
      if (name === 'bash') return !!options.shell?.();
      if (name === 'browser') return !!pageId && !!options.browser?.();
      if (name === 'read_doc') return !!readDoc || web;
      return web;
    });
  };

  const webRead = async (
    tool: 'web_open' | 'web_search',
    value: string,
    signal: AbortSignal,
    access: 'cached' | 'live' = 'cached',
  ): Promise<string> => {
    const url = tool === 'web_open' && URL.canParse(value) ? new URL(value) : undefined;
    if (tool === 'web_open' && (!url || (url.protocol !== 'https:' && url.protocol !== 'http:')))
      throw new Error('Only public http(s) URLs can be opened.');
    const commands = url ? { open: [{ ref_id: url.href }] } : { search_query: [{ q: value }] };
    let reason: WebReadDiagnostic['reason'] | undefined;
    try {
      const service = options.webSearch?.();
      if (!service || !options.runEffect || !(await options.runEffect(service.available, signal))) {
        reason = 'unavailable';
      } else {
        const { output } = await options.runEffect(service.search({ commands, access }), signal);
        reason = webFailure(output);
        if (!reason) return output;
      }
    } catch {
      signal.throwIfAborted();
      reason = 'provider_error';
    }
    // Only the configured prefetch can request live access. Never retry a provider denial or an arbitrary model URL.
    if (access === 'live' && url && (reason === 'internal_error' || reason === 'empty')) {
      const { text, ...diagnostic } = await recoverArticle(url, options, signal);
      options.onWebReadDiagnostic?.({ tool, reason, ...diagnostic });
      if (text) return text;
    } else {
      options.onWebReadDiagnostic?.({ tool, reason });
    }
    throw new Error('No usable web evidence. Continue with other allowed sources.');
  };

  const runTool = async (
    name: ReviewTool,
    args: unknown,
    signal: AbortSignal,
    pageId: string | undefined,
    allowOpen: boolean,
    access: 'cached' | 'live' = 'cached',
  ): Promise<ToolRead> => {
    const value = (key: string) => {
      const raw = (args as Record<string, unknown> | undefined)?.[key];
      return bounded(raw, 2048, key);
    };
    try {
      let output: string;
      if (name === 'web_search') {
        output = await webRead(name, value('query'), signal);
      } else if (name === 'web_open') {
        output = await webRead(name, value('url'), signal, access);
      } else if (name === 'browser') {
        const browser = options.browser?.();
        if (!browser || !pageId) throw new Error('Reviewed page unavailable.');
        const cleanups: Array<() => void | Promise<void>> = [];
        try {
          const page = browser.bind({ sessionId: execution.sessionId, signal, onDispose: (fn) => cleanups.push(fn) });
          const search = value('search');
          output = await page.snapshot({ pageId, fresh: true, ...(search ? { search } : {}) });
        } finally {
          for (const cleanup of cleanups.reverse()) await cleanup();
        }
      } else if (name === 'bash') {
        const shell = options.shell?.();
        if (!shell) throw new Error('Shell unavailable.');
        const query = value('query').trim();
        if (!/^[\p{L}\p{N} ._-]{1,160}$/u.test(query)) throw new Error('Use plain topic words only.');
        output = '';
        const { exitCode } = getOrThrow(
          await shell.exec(
            "rg --no-config --no-follow -niF -m 5 -g '*.md' -g '*.mdx' -- '" + query + "' .",
            {
              cwd: execution.cwd,
              inheritEnv: false,
              env: execution.environment?.PATH ? { PATH: execution.environment.PATH } : {},
              onOutput: (text, _ctx, { stream }) => {
                if (stream === 'stdout' && output.length < MAX_TOOL_OUTPUT) output += text;
              },
            },
            withAbortSignal(signal, BACKGROUND_CONTEXT),
          ),
        );
        if (exitCode === 1) output = 'No matches.';
        else if (exitCode !== 0) throw new Error('Workspace search failed.');
      } else {
        const target = value('path');
        if (/^https?:\/\//iu.test(target)) {
          if (!allowOpen) throw new Error('Opening URLs is disabled.');
          output = await webRead('web_open', target, signal);
        } else if (readDoc) output = await readDoc(target, signal);
        else throw new Error('Workspace files are unavailable.');
      }
      return { output: trimToolText({ text: output, maxChars: MAX_TOOL_OUTPUT, retain: 'head-tail' }).text };
    } catch (error) {
      signal.throwIfAborted();
      return {
        status: 'unavailable',
        output: trimToolText({ text: `Tool failed: ${message(error)}`, maxChars: MAX_TOOL_OUTPUT, retain: 'head-tail' })
          .text,
      };
    }
  };

  const reviewWith = async (
    model: string,
    thinkingLevel: ThinkingLevel | undefined,
    request: ReviewRequest,
    active: readonly ActiveReviewRule[],
    correlationId: string | undefined,
    signal: AbortSignal,
    evidence: Evidence[],
    history?: ReturnType<typeof historyTools>,
  ): Promise<{ raw: unknown[]; certainty?: number; prompt?: ReviewResult['prompt'] } | undefined> => {
    const scored = history !== undefined && GOAL_SCORED_SUBJECTS.includes(request.subject);
    const completion = execution.toolCompletion!;
    const pageId = request.facts?.pageId;
    const budgets = history ? [] : active.flatMap((rule) => rule.maxToolCalls ?? []);
    const maxReads = budgets.length ? Math.min(...budgets) : DEFAULT_TOOL_CALLS;
    const available =
      request.tools === 'none'
        ? []
        : history
          ? Object.entries(HISTORY_TOOLS).map(([name, tool]) => ({ name, ...tool }))
          : (await readTools(active, pageId, signal)).map((name) => ({ name, ...READ_TOOLS[name] }));
    const allowOpen = available.some(({ name }) => name === 'web_open');
    const resultTool = {
      name: RESULT_TOOL,
      description: 'Return the rule findings.',
      parameters: resultSchema(
        active.map(({ id }) => id),
        scored,
      ),
    };
    const payload = {
      subject: request.subject,
      phase: request.phase,
      facts: request.facts,
      text: request.content.text,
      ...(request.content.inserted === undefined ? {} : { inserted: request.content.inserted }),
      ...(request.content.structure === undefined ? {} : { structure: request.content.structure }),
      rules: active.map(({ id, prose }) => ({ id, rule: prose })),
    };
    // Model fallbacks reuse evidence and share one read budget. History is scoped to its own attempt.
    const toolResults: Evidence[] = history ? [] : evidence;
    if (allowOpen && !toolResults.length) {
      for (const url of linkedSources(request.content.text, active).slice(0, maxReads)) {
        signal.throwIfAborted();
        const read = await runTool('web_open', { url }, signal, pageId, true, 'live');
        toolResults.push({ tool: 'web_open', input: { url }, ...read });
      }
    }
    // One schema correction shares the original deadline, history and read budget.
    let correction: string | undefined;
    let repaired = false;
    let prompt: ReviewResult['prompt'];
    const rounds = maxReads - toolResults.length + (history ? 2 : 1);
    for (let round = 0; round < rounds; round += 1) {
      signal.throwIfAborted();
      const last = round === rounds - 1 || toolResults.length >= maxReads;
      const promptContext: ReviewPromptContext = {
        tools: request.tools === 'none' ? 'none' : 'default',
        history: history !== undefined,
        scored,
        last,
        maxFindings: MAX_FINDINGS,
        maxMessage: MAX_MESSAGE,
        maxReads,
      };
      const definition = reviewPromptRequest(promptContext, { ...PROMPT_LIMITS, maxReads }, correction);
      const prompts = options.prompts?.();
      if (!prompts) throw new ModelPromptUnavailableError(definition.id);
      const composed = await prompts.compose(definition, promptContext);
      prompt = { id: definition.id, source: composed.source, revision: composed.revision };
      const response = await completion.complete(model, {
        systemPrompt: composed.text,
        input: JSON.stringify(toolResults.length === 0 ? payload : { ...payload, toolResults }),
        maxTokens: 1024,
        signal,
        recordUsage: true,
        ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
        ...(correlationId === undefined ? {} : { correlationId }),
        tools: [...(last ? [] : available), resultTool],
        ...(request.content.images === undefined ? {} : { images: request.content.images }),
      });
      signal.throwIfAborted();
      const result = response.toolCalls.find((item) => item.name === RESULT_TOOL);
      const reads = response.toolCalls.filter((item) => available.some((tool) => tool.name === item.name));
      if (history) {
        const issue = result
          ? response.toolCalls.length === 1
            ? historyResultError(result.arguments, active, scored)
            : 'Call return_result alone, not in a batch.'
          : last || reads.length === 0
            ? 'No valid tool call. Use a listed tool, not prose.'
            : undefined;
        correction = undefined;
        if (issue) {
          if (repaired || round === rounds - 1) throw new Error(`Invalid history review response: ${issue}`);
          repaired = true;
          correction = `Previous response invalid: ${issue} Reassess the same evidence and preserve all supported findings.`;
          continue;
        }
      }
      if (result) {
        if (
          !history &&
          request.strict &&
          (response.toolCalls.length !== 1 ||
            typeof result.arguments !== 'object' ||
            result.arguments === null ||
            Array.isArray(result.arguments) ||
            Object.keys(result.arguments).length !== 1)
        )
          return undefined;
        const args = result.arguments as { findings?: unknown; certainty?: number } | undefined;
        if (!Array.isArray(args?.findings)) return undefined;
        return { raw: args.findings, ...(scored ? { certainty: args.certainty } : {}), ...(prompt ? { prompt } : {}) };
      }
      if (last || reads.length === 0) return undefined;
      for (const call of reads) {
        if (toolResults.length >= maxReads) break;
        signal.throwIfAborted();
        toolResults.push({
          tool: call.name,
          input: history ? bounded(JSON.stringify(call.arguments), 512, 'history arguments') : call.arguments,
          ...(history
            ? { output: history.read(call.name, call.arguments) }
            : await runTool(call.name as ReviewTool, call.arguments, signal, pageId, allowOpen)),
        });
      }
    }
    return undefined;
  };

  const runReview =
    (goal?: ReviewGoalRevision, pinModel = false) =>
    async (
      input: ReviewRequest,
      signal: AbortSignal,
      authorization?: ReviewProviderAuthorization,
    ): Promise<ReviewResult> => {
      signal.throwIfAborted();
      const request = checkedRequest(
        goal ? { ...input, models: undefined, tools: 'default', findingFormat: 'standard' } : input,
      );
      const correlationId = request.correlationId ?? globalThis.crypto.randomUUID();
      const story = !goal && request.findingFormat === 'story-annotated';
      const pinned = !goal && request.pinModels;
      const inline = pinned && request.ruleScope === 'inline-only';
      const events: ReviewModelAttempt[] = [];
      const snapshot = inline
        ? { rules: {}, policyReadable: true as const, policyRevision: 'inline-only' }
        : await options.loadConfig(signal);
      if (!snapshot.policyReadable) {
        return {
          status: 'unavailable',
          findings: [],
          reason: snapshot.warning ?? snapshot.error ?? 'Review rules could not be read.',
          policyRevision: snapshot.policyRevision,
          policyReadable: false,
          correlationId,
        };
      }
      const { active, rendered, matchedRules } = collectMatches(snapshot.rules, request);
      const meta = {
        ...(story ? { attempts: events } : {}),
        ...(rendered ? { rendered: true } : {}),
        policyRevision: snapshot.policyRevision,
        policyReadable: true,
        correlationId,
      };
      if (active.length === 0) return { status: 'not-applicable', findings: [], ...meta };

      const unavailable = (reason: string): ReviewResult => ({
        status: 'unavailable',
        findings: active.flatMap(({ id, severity: level, block, escalateAfter }): ReviewFinding[] => {
          if (level === 'human') {
            return [
              {
                ruleId: id,
                severity: 'human',
                message: `The AI reviewer could not run (${reason}), so a person must review this.`,
                phase: request.phase,
              },
            ];
          }
          if (block) {
            return [
              {
                ruleId: id,
                severity: 'error',
                message: `Blocked: the AI reviewer could not run (${reason}) and this rule blocks when it cannot.`,
                phase: request.phase,
                ...(escalateAfter === undefined ? {} : { escalateAfter }),
              },
            ];
          }
          return [];
        }),
        reason,
        ...meta,
      });

      const lifetime = AbortSignal.any([signal, options.signal]);
      let timeout: AbortSignal | undefined;
      let reservation: string | undefined;
      const freshness = options.freshness;
      let permit: Awaited<ReturnType<typeof semaphore.acquire>> | undefined;
      try {
        lifetime.throwIfAborted();
        const policy = inline
          ? undefined
          : await options.reviewConfig?.()?.resolve({ directory: execution.cwd, signal: lifetime });
        const config = inline || policy ? undefined : await options.resolveConfig?.(lifetime);
        lifetime.throwIfAborted();
        if (!execution.toolCompletion || !execution.textCompletion) return unavailable('No review model is available.');
        const images = request.content.images !== undefined && request.content.images.length > 0;
        const goalPinTier = pinModel && isModelTierName(request.model) ? request.model : undefined;
        if (pinModel && !goalPinTier && !request.model?.includes('/'))
          return unavailable('Choose a tier or provider/model in Settings > Reviews for Goal review.');
        const session =
          pinned || pinModel
            ? undefined
            : reference((await execution.session.readModelSettings?.())?.model ?? execution.model);
        const tierService = options.modelTiers?.();
        const expandedTiers = new Map<ModelChoiceTier, readonly ReviewModelCandidate[]>();
        const resolveTier = async (tier: ModelChoiceTier): Promise<readonly ReviewModelCandidate[]> => {
          if (!tierService) return [];
          const cached = expandedTiers.get(tier);
          if (cached) return cached;
          const resolved = (
            await tierService.resolve({
              consumer: 'po-review',
              tier,
              session: 'never',
              signal: lifetime,
            })
          ).choices.map((choice): ReviewModelCandidate => ({
            model: choice.model,
            ...(choice.thinking === undefined ? {} : { thinking: choice.thinking }),
          }));
          expandedTiers.set(tier, resolved);
          return resolved;
        };
        const expandCandidates = async (
          candidates: readonly ReviewModelCandidate[],
        ): Promise<ReviewModelCandidate[]> => {
          const result: ReviewModelCandidate[] = [];
          for (const candidate of candidates) {
            if (isModelTierName(candidate.model)) {
              result.push(...(await resolveTier(candidate.model)));
            } else {
              result.push(candidate);
            }
          }
          return result;
        };
        // Host tiers sit after every configured model and before the session model; pins never use them.
        const tierModels: readonly ReviewModelCandidate[] =
          pinned || pinModel || !tierService ? [] : await resolveTier(request.tier ?? 'fast');
        const healthEntries = tierService?.health().entries ?? [];
        const cooling = (model: string) =>
          healthEntries.some(
            (entry) =>
              entry.until > Date.now() &&
              (entry.key === model || (entry.scope === 'provider' && model.startsWith(`${entry.key}/`))),
          );
        const chain = (request.models ?? []).map((model) => ({ model }));
        const named: ReviewModelCandidate[] = pinned
          ? await expandCandidates(chain)
          : pinModel
            ? goalPinTier
              ? [...(await resolveTier(goalPinTier))]
              : [{ model: request.model! }]
            : [
                ...(await expandCandidates([
                  ...chain,
                  ...[request.model, ...active.map((rule) => rule.model)].flatMap((model) =>
                    model ? [{ model }] : [],
                  ),
                  ...(policy?.candidates ??
                    (config?.reviewModels ?? options.reviewModels ?? []).map((model) => ({ model }))),
                ])),
                ...tierModels,
                ...(session ? [{ model: session }] : []),
              ];
        let combined = lifetime;
        let catalog: Awaited<ReturnType<NonNullable<typeof execution.getAvailableModels>>> | undefined;
        const loadCatalog = async () => {
          catalog ??= (await execution.getAvailableModels?.()) ?? [];
          combined.throwIfAborted();
          return catalog;
        };
        const resolve = async (candidate: ReviewModelCandidate) => {
          const slash = candidate.model.indexOf('/');
          if (
            slash < 0 ||
            (candidate.allowHyphenThinking && THINKING_LEVELS.some((level) => candidate.model.endsWith(`-${level}`))) ||
            (catalog && execution.getAvailableModels)
          ) {
            return resolveAvailableModelCandidate(candidate, await loadCatalog());
          }
          // Qualified IDs can be checked directly, without refreshing every provider.
          const provider = candidate.model.slice(0, slash);
          const literal = candidate.model.slice(slash + 1);
          const { baseModel } = splitKnownThinkingSuffix(literal);
          const exact = baseModel !== literal ? execution.getModel?.(provider, literal) : undefined;
          return resolveAvailableModelCandidate(candidate, [
            { provider, id: exact ? literal : baseModel, input: exact?.input },
          ]);
        };
        if (
          goal &&
          (!['goal.complete', 'goal.block', 'goal.resume'].includes(request.subject) ||
            request.phase !== 'before' ||
            images)
        )
          return unavailable('Invalid goal history review request.');
        // Use the bound session, never caller facts or historical tool errors, for live queue state.
        if (goal) {
          const activity = await execution.session.activity();
          lifetime.throwIfAborted();
          if (activity.hasPendingMessages !== false)
            return unavailable('The session message queue must be clear before goal review.');
        }
        const evidence: Evidence[] = [];
        let rows: Awaited<ReturnType<typeof readHistory>> | undefined;
        if (input.freshness) {
          if (!freshness) return unavailable('Review freshness is unavailable.');
          const settings = { ...input.freshness };
          if (goal) {
            rows = await readHistory(execution, goal, request.subject, lifetime, options.runEffect);
            settings.evidenceDigest = computeReviewDigest({ goal, rows, evidence: settings.evidenceDigest });
            settings.reuse = 'none';
          }
          const budgets = active.flatMap((rule) => rule.maxToolCalls ?? []);
          const maxReads = budgets.length ? Math.min(...budgets) : DEFAULT_TOOL_CALLS;
          const context: ReviewPromptContext = {
            tools: request.tools === 'none' ? 'none' : 'default',
            history: !!goal,
            scored: !!goal && GOAL_SCORED_SUBJECTS.includes(request.subject),
            last: maxReads === 0,
            maxFindings: MAX_FINDINGS,
            maxMessage: MAX_MESSAGE,
            maxReads,
          };
          const definition = reviewPromptRequest(context, { ...PROMPT_LIMITS, maxReads });
          const prompt = story ? undefined : await options.prompts?.()?.compose(definition, context);
          const tools =
            story || goal || request.tools === 'none' ? [] : await readTools(active, request.facts.pageId, lifetime);
          const prepared = await freshness.prepare(
            {
              request: { ...request, freshness: settings },
              rules: matchedRules,
              policyRevision: snapshot.policyRevision,
              configuration: {
                active,
                named,
                pinned,
                pinModel,
                tools,
                prompt: story ? 'story-annotated-v1' : prompt?.revision,
                source: prompt?.source,
                fallback: policy?.fallback ?? config?.reviewFallback ?? options.fallback,
                authorization: authorization && {
                  provider: authorization.provider,
                  model: authorization.model,
                  billingSource: authorization.billingSource,
                },
              },
              reusable:
                !goal &&
                !authorization &&
                (story ? !!settings.evidenceDigest : !!prompt && (tools.length === 0 || !!settings.evidenceDigest)),
            },
            lifetime,
          );
          if (prepared.state === 'hit') return { ...prepared.result, ...meta };
          reservation = prepared.token;
          lifetime.throwIfAborted();
        }
        const finish = async (result: ReviewResult) => {
          if (!reservation || !freshness) return result;
          lifetime.throwIfAborted();
          const committed = await freshness.commit(reservation, result);
          reservation = undefined;
          return committed;
        };
        const tried = new Set<string>();
        let attempts = 0;
        let failure: string | undefined;
        const attempt = async (models: readonly ReviewModelCandidate[]) => {
          for (const candidate of models) {
            combined.throwIfAborted();
            if (attempts >= MAX_ATTEMPTS) break;
            if (pinned && !candidate.model.includes('/')) continue;
            const resolved = await resolve(candidate);
            const exactTarget = (target: string | undefined) =>
              target !== undefined &&
              (resolved?.canonicalId === target ||
                resolved?.canonicalId === splitKnownThinkingSuffix(target).baseModel);
            if (
              !resolved ||
              (pinned && !exactTarget(candidate.model)) ||
              (pinModel && !goalPinTier && !exactTarget(request.model)) ||
              tried.has(resolved.canonicalId)
            )
              continue;
            const { canonicalId: model, thinking, modelInfo } = resolved;
            tried.add(model);
            if (cooling(model)) continue;
            if (
              authorization !== undefined &&
              (authorization.provider !== modelInfo.provider ||
                authorization.model !== modelInfo.id ||
                !authorization.billingSource?.trim())
            )
              continue;
            if (!execution.textCompletion!.available(model)) continue;
            if (
              images &&
              !(modelInfo.input ?? execution.getModel?.(modelInfo.provider, modelInfo.id)?.input)?.includes('image')
            )
              continue;
            // The first usable candidate sets one budget for queueing and all retries.
            if (!timeout) {
              timeout = AbortSignal.timeout(
                clampReviewTimeout(
                  candidate.timeoutMs ?? policy?.timeoutMs ?? config?.reviewTimeoutMs ?? options.timeoutMs,
                ),
              );
              combined = AbortSignal.any([lifetime, timeout]);
              permit = await semaphore.acquire(combined);
            }
            combined.throwIfAborted();
            // Billing can change while this review waits for a permit.
            if (
              authorization !== undefined &&
              authorization.resolveBillingSource(modelInfo.provider, modelInfo.id) !== authorization.billingSource
            )
              continue;
            attempts += 1;
            try {
              if (story) {
                const limit = execution.getModel?.(modelInfo.provider, modelInfo.id)?.maxTokens;
                const annotated = await reviewStory(
                  execution,
                  model,
                  limit,
                  request,
                  active,
                  correlationId,
                  combined,
                  events,
                );
                return { model, annotated };
              }
              if (goal) rows ??= await readHistory(execution, goal, request.subject, combined, options.runEffect);
              const history = rows ? historyTools(rows, request.subject) : undefined;
              const result = await reviewWith(
                model,
                thinking,
                request,
                active,
                correlationId,
                combined,
                evidence,
                history,
              );
              tierService?.report(model, { ok: true });
              return { model, history, result };
            } catch (error) {
              if (combined.aborted) throw error instanceof Error ? error : new Error(String(error));
              failure = message(error);
              if (!story) tierService?.report(model, { error: failure });
              if (story ? !(error instanceof StoryAttemptFallbackError) : !isRetryableModelFailure(failure))
                throw error instanceof Error ? error : new Error(String(error));
            }
          }
          return undefined;
        };
        let answer = await attempt(named);
        combined.throwIfAborted();
        if (
          !answer &&
          !pinned &&
          !pinModel &&
          attempts < MAX_ATTEMPTS &&
          (policy?.fallback ?? config?.reviewFallback ?? options.fallback) === 'any'
        ) {
          answer = await attempt((await loadCatalog()).map(({ provider, id }) => ({ model: `${provider}/${id}` })));
          combined.throwIfAborted();
        }
        if (!answer) {
          if (pinModel)
            return unavailable(
              'Goal reviewer ' +
                request.model +
                ' is unavailable. Check provider access or choose another model in Settings > Reviews.',
            );
          if (failure !== undefined) return unavailable(`The review failed: ${failure}`);
          return unavailable(
            named.length === 0 && !catalog?.length
              ? 'No review model is available.'
              : `No available review model${images ? ' accepts images' : ''}.`,
          );
        }
        if (answer.annotated)
          return await finish({ status: 'reviewed', ...answer.annotated, model: answer.model, ...meta });
        if (!answer.result || (request.strict && answer.result.raw.length > MAX_FINDINGS))
          return unavailable('The review returned malformed output.');
        const ruleById = new Map(active.map((rule) => [rule.id, rule]));
        const seen = new Set<string>();
        const findings: ReviewFinding[] = [];
        const items = answer.result.raw as { ruleId?: unknown; message?: unknown }[];
        for (const item of items.slice(0, MAX_FINDINGS)) {
          const rule = typeof item?.ruleId === 'string' ? ruleById.get(item.ruleId) : undefined;
          if (
            rule === undefined ||
            typeof item.message !== 'string' ||
            !item.message.trim() ||
            (request.strict && (Object.keys(item).length !== 2 || item.message.length > MAX_MESSAGE))
          ) {
            if (request.strict) return unavailable('The review returned malformed output.');
            continue;
          }
          // safety-cap: review finding message schema bound
          const text = item.message.trim().slice(0, MAX_MESSAGE);
          const key = `${rule.id}\0${text}`;
          if (seen.has(key)) continue;
          seen.add(key);
          findings.push({
            ruleId: rule.id,
            severity: rule.severity,
            message: text,
            phase: request.phase,
            ...(rule.escalateAfter === undefined ? {} : { escalateAfter: rule.escalateAfter }),
          });
        }
        const references =
          answer.history &&
          (answer.result.certainty !== undefined || !findings.some((item) => item.severity !== 'warn'))
            ? answer.history.references()
            : undefined;
        return await finish({
          status: 'reviewed',
          findings,
          model: answer.model,
          ...meta,
          ...(answer.result.certainty === undefined ? {} : { certainty: answer.result.certainty }),
          ...(references ? { references } : {}),
          ...(answer.result.prompt ? { prompt: answer.result.prompt } : {}),
        });
      } catch (error) {
        if (signal.aborted) throw error instanceof Error ? error : new Error(String(error));
        if (options.signal.aborted) return unavailable('The review session closed.');
        return unavailable(timeout?.aborted ? 'The review timed out.' : `The review failed: ${message(error)}`);
      } finally {
        // An aborted provider can still be running. Release only after its promise settles.
        permit?.release();
        if (reservation) await freshness?.release(reservation);
      }
    };
  return {
    sessionId: execution.sessionId,
    ...(options.freshness ? { freshness: options.freshness } : {}),
    async matchRules(input): Promise<ReviewMatchResult> {
      const request = checkedMatchRequest(input);
      const snapshot = await options.loadConfig(options.signal);
      const { matchedRules, rendered } = collectMatches(snapshot.rules, request);
      return {
        status: snapshot.status,
        policyReadable: snapshot.policyReadable,
        policyRevision: snapshot.policyRevision,
        rules: matchedRules,
        ...(snapshot.disabledRuleIds ? { disabledRuleIds: snapshot.disabledRuleIds } : {}),
        rendered,
        ...(snapshot.warning === undefined ? {} : { warning: snapshot.warning }),
      };
    },
    review: runReview(),
    reviewGoal: (request, goal, signal) =>
      runReview({ id: goal.id, text: goal.text, startedAt: goal.startedAt }, request.pinModel)(
        { ...request, strict: true },
        signal,
      ),
  };
}
