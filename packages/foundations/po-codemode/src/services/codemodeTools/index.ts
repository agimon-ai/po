import {
  ApprovalPendingError,
  gateApproval,
  isUnattended,
  type PoApprovalPolicy,
  type PoApprovalService,
  type PoApprovedCall,
} from '@agimon-ai/po-core/approval';
import type { BackgroundWorkProvider } from '@agimon-ai/po-core/backgroundWork';
import type {
  PoCodemodeAccess,
  PoCodemodeCall,
  PoCodemodeNamespace,
  PoCodemodeOperation,
  PoCodemodeRun,
  PoCodemodeService,
} from '@agimon-ai/po-core/codemode';
import {
  invalidImageReason,
  type PoHeadlessCommand,
  type PoHeadlessContent,
  type PoHeadlessExecutionContext,
  type PoHeadlessTool,
  type PoHeadlessToolResult,
} from '@agimon-ai/po-core/headless';
import { translateMessage } from '@agimon-ai/po-core/locale';
import type { PoOperationRunner } from '@agimon-ai/po-core/operationHook';
import type { FileSystem, PoIsolateResult, PoIsolateService, PoNpm } from '@agimon-ai/po-core/platform';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { createResourceManager, type PoResourceManager, type AuditTrailService } from '@agimon-ai/po-core/serverPlugin';
import type { PoShellEnvironmentBinding } from '@agimon-ai/po-core/shell';
import { rankText } from '@agimon-ai/po-core/textRank';
import { boundToolText } from '@agimon-ai/po-core/toolOutput';
import { Cause, Context, Deferred, Effect, Exit, Option, References, Schedule, type Fiber, type Path } from 'effect';

import {
  CODEMODE_STOP_COMMAND,
  MAX_INSPECTOR_SNAPSHOTS,
  RECENT_SCRIPT_TTL_MS,
} from '../../constants/backgroundScripts';
import { PO_CODEMODE_CORE_ERROR_CODES } from '../../constants/codemodePolicy';
import { FILE_FAILURES } from '../../constants/fileFailures';
import {
  ExecCapacity,
  ExecDeadlineError,
  ExecFailed,
  ExecHostFailure,
  ExecInvalidInput,
  OperationRejectedError,
  type ExecCause,
} from '../../dataTypes/codemodeErrors';
import {
  DEFAULT_EXEC_TIMEOUT_MS,
  DiscoverToolSchema,
  ExecToolSchema,
  ExecCancelToolSchema,
  MAX_EXEC_TIMEOUT_MS,
  MIN_EXEC_TIMEOUT_MS,
  REMOTE_DEFAULT_EXEC_TIMEOUT_MS,
  REMOTE_MAX_EXEC_TIMEOUT_MS,
  RunScriptToolSchema,
  type DiscoverToolParams,
  type ExecToolParams,
  type ExecCancelToolParams,
  type RunScriptToolParams,
} from '../../schemas/codemodeTools';
import type {
  BackgroundScriptDetail,
  BackgroundScriptOutcome,
  BackgroundScriptSummaryView,
  BackgroundScriptView,
  InspectApprovalView,
  InspectFailureView,
  InspectRejectionView,
  RecentBackgroundScriptView,
} from '../../types/backgroundScripts';
import { createArgumentWarningReporter } from '../argumentRecovery';
import { type PoCodemodeMember, readCodemodeMembers, resolveCodemodeTypes } from '../codemodeDeclarations';
import { codemodeGuide } from '../codemodePolicy';
import type { CodemodeScriptsPort } from '../codemodeScripts/type';
import {
  createCodemodeSurface,
  FORK_READONLY_FILES_MEMBERS,
  forkAllowedMembersOf,
  forkAllowsMember,
  forkCallerAllowed,
  isForkReadonly,
  memberAllowed,
  nativeOperationOf,
  pruneMembers,
  resolveMemberAccess,
} from '../codemodeSurface';
import { createFsModule, FS_ACCESS } from '../fsModule';
import { scriptPath, toPathModuleLike, warn } from '../fsModule/platform';
import { createSessionPath, type PathModuleLike } from '../fsModule/sessionPath';
import { projectScriptDetail } from '../scriptInspectApi';

const FOREGROUND_WAIT_MS = 30_000;
const MAX_EXEC_RESULT_CHARS = 16_384;
const MAX_DECLARATION_CHARS = 24_000;
const CONTINUATION_CHARS = 512;
const MAX_QUERY_HITS = 40;
const standaloneResources = createResourceManager();
// Recorded calls ride the result's details into the transcript, so they are few and small.
const MAX_RECORDED_CALLS = 50;
// Match autocompact's most recent paths per list, independently of the transcript card budget.
const MAX_FILE_PATHS = 500;
// A running exec shows its finished calls, so their outputs appear before the script ends.
const UPDATE_INTERVAL_MS = 500;
const MAX_RECORDED_TEXT = 8_000;
const MAX_RECORDED_JSON = 16_000;
const MAX_LISTED_SCRIPTS = 20;
const MAX_IMAGES = 4;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_APPROVAL_BINDINGS = 1_024;
const DEFAULT_IMAGE_MIME = 'image/png';
// A background script's first line names it on the page; longer lines truncate there anyway.
const MAX_SCRIPT_LABEL = 200;
const MAX_EXEC_DESCRIPTION = 8_000;
const MAX_CATALOG_SUMMARY = 160;
const CATALOG_OVERFLOW_RESERVE = 48;
const GLOBALS_HELP =
  'Globals: console.log/info/warn/error, image(data, mimeType?) to return a screenshot, sleep(ms), ' +
  'atob/btoa, and (on Node hosts) Buffer, TextEncoder, TextDecoder, URL, URLSearchParams, structuredClone. ' +
  'Return a value with `return`.';
const SCRIPTS_HELP =
  'Every exec run is saved. Call a saved script with `await (await import(specifier))(args)`; ' +
  'inside it, `args` is the argument and its `return` is the result. ' +
  'To fix a failed run, edit its saved file with files.edit and rerun it with run_script({ path }) instead of resending the code.';

/** The saved file behind a run: what `import()` takes and where the agent can edit it. */
interface ScriptFile {
  readonly specifier: string;
  readonly path: string;
}

/** How a run started: inline `exec` code, or a saved file rerun by `run_script` with optional `args`. */
interface ScriptLaunch {
  readonly toolName: 'exec' | 'run_script';
  /** The file that already holds the code; nothing new is saved. */
  readonly preparedScript?: ScriptFile;
}

const EXEC_LAUNCH: ScriptLaunch = { toolName: 'exec' };

// Built from the ESC code point so the source holds no control character.
const ANSI_PATTERN = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;?]*[ -/]*[@-~]`, 'gu');

/** Terminal color codes from compilers are noise in a tool result. */
function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, '');
}

export interface CodemodeToolsOptions {
  resources?: PoResourceManager;
  resourceSession?: string;
  readonly registry: PoCodemodeService;
  /** Resolved per call, so a host that binds the isolate late still works. */
  readonly isolate: () => PoIsolateService | undefined;
  /** Session observers publish capability metadata, never execution handles. */
  readonly discovery?: (bounded: boolean) => Pick<PoIsolateService, 'liveObjects'> | undefined;
  readonly restrictedIsolate?: () => PoIsolateService | undefined;
  /** Saves every exec body and backs `import()`; without it nothing is saved or importable. */
  readonly scripts?: CodemodeScriptsPort;
  readonly npm?: () => PoNpm | undefined;
  /** Whether bash is active for the calling agent (or the current session surface when unspecified). */
  readonly bashActive?: (callerToolNames?: readonly string[]) => boolean;
  /** The current package configuration's direct native import exclusions. */
  readonly deniedImports?: () => Promise<readonly string[]>;
  /** The session's `po/fs`, behind `import('node:fs')` in scripts on hosts with live objects. */
  readonly fs?: () => FileSystem | undefined;
  /** Optional injected host path service (or full `node:path`-like module); defaults to the portable fallback. */
  readonly path?: Path.Path | PathModuleLike;
  /** Optional lazy audit trail resolver for committed filesystem mutations. */
  readonly audit?: () => AuditTrailService | undefined;
  readonly signal?: AbortSignal;
  readonly onBackgroundChange?: () => void;
  /** Coalesced 500ms progress callback for channel updates only; never triggers backgroundWork.update(). */
  readonly onBackgroundProgress?: () => void;
  /** The session's `po/approval`; without it `ask` members run and `human` members refuse. */
  readonly approval?: () => PoApprovalService | undefined;
  /** The host's operation hook dispatcher behind `run.operation`; without it hooked members just run. */
  readonly runOperation?: PoOperationRunner;
  /** Sends one closed-schema usage event; the caller adds the session and owns the telemetry sink. */
  readonly recordEvent?: (event: string, attributes: Readonly<Record<string, string | number | boolean>>) => void;
  /** Disable background runs and background promotion (used by bounded foreground remote MCP code mode). */
  readonly allowBackground?: boolean;
  /** Override default foreground deadline in milliseconds. */
  readonly defaultTimeoutMs?: number;
  /** Cap foreground deadline in milliseconds. */
  readonly maxTimeoutMs?: number;
  /** Reads the authoritative non-secret shell environment binding at admission and approval replay. */
  readonly environmentBinding?: () => Promise<PoShellEnvironmentBinding | undefined>;
  /** Optional binding store shared across sibling instances in one session (e.g. local and remote MCP). */
  readonly approvalBindings?: Map<string, PoShellEnvironmentBinding>;
}

export interface CodemodeTools {
  readonly discover: PoHeadlessTool<typeof DiscoverToolSchema>;
  readonly exec: PoHeadlessTool<typeof ExecToolSchema>;
  readonly execCancel: PoHeadlessTool<typeof ExecCancelToolSchema>;
  /** Reruns a saved script file, usually after editing a failed `exec` run. */
  readonly runScript: PoHeadlessTool<typeof RunScriptToolSchema>;
  readonly backgroundWork: BackgroundWorkProvider;
  /** `/background-scripts-stop <id>`: the page's stop control for one background script. */
  readonly stopCommand: PoHeadlessCommand;
  /** The session's live background scripts, newest last, as the page shows them. */
  backgroundScripts(sessionId: string): BackgroundScriptView[];
  /** Recently finished scripts retained in memory for inspection, newest ended first. */
  recentBackgroundScripts(sessionId: string, now?: number): RecentBackgroundScriptView[];
  /** Read bounded live or retained terminal script details for the owning session. */
  readScriptDetail(sessionId: string, scriptId: string, sinceRev?: number): BackgroundScriptDetail | undefined;
  /** Replays an approved member, skipping only its static approval gate. */
  runApproved(call: PoApprovedCall, signal: AbortSignal, sessionId: string): Promise<unknown>;
  dispose(): Promise<void>;
}

interface CodemodeEffects {
  runExit: Context.Service.Shape<typeof PoInvocation>['runExit'];
}

// Only the public standalone factory lacks a mounted host invocation.
function standaloneEffects(): CodemodeEffects {
  return { runExit: Effect.runPromiseExitWith(Context.make(References.MinimumLogLevel, 'Info')) };
}

interface ExecUpdates {
  send?: (result: PoHeadlessToolResult) => void;
  notify?: () => void;
}

const SAFE_CALL_NAME = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/u;

function safeCallName(name: string): string {
  // safety-cap: UI live-state call name bound
  return SAFE_CALL_NAME.test(name) ? name.slice(0, 128) : 'other';
}

interface ExecLiveState {
  readonly code: string;
  readonly calls: PoCodemodeCall[];
  readonly outputLines: string[];
  readonly outputImagesCount: () => number;
  readonly approvals: PendingApproval[];
  readonly rejections: OperationRejection[];
  totalCalls: number;
  lastCallName?: string;
  revision: number;
  onProgress?: () => void;
}

/** Whether a foreground run may still move to the background: members waiting on the person hold it. */
interface ExecForeground {
  holds: number;
  detached: boolean;
  /** The run's finished calls, so a handoff keeps the rows the page already shows. */
  calls?: readonly PoCodemodeCall[];
  /** Shared live state for background inspection once adopted. */
  live?: ExecLiveState;
}

/** Optional host contract (PoHeadlessSession.lifecycle.scheduleIdle): run a task after a delay on the host scheduler. */
interface IdleLifecycle {
  scheduleIdle(delayMs: number, task: () => void | Promise<void>): () => void;
}

const hasIdleLifecycle = (session: unknown): session is { lifecycle: IdleLifecycle } => {
  const lifecycle = (session as { lifecycle?: { scheduleIdle?: unknown } } | undefined)?.lifecycle;
  return typeof lifecycle?.scheduleIdle === 'function';
};

const IDLE_RETRY_MS = 250;

/** Retry on the host lifecycle scheduler when the session exposes one (one shared timer wheel); otherwise poll every 250ms. */
export const idleRetrySchedule = (session: unknown): Schedule.Schedule<unknown> => {
  if (!hasIdleLifecycle(session)) return Schedule.spaced(IDLE_RETRY_MS);
  const { lifecycle } = session;
  const wait = Effect.callback<void>((resume) => {
    const cancel = lifecycle.scheduleIdle(IDLE_RETRY_MS, () => resume(Effect.void));
    return Effect.sync(cancel);
  });
  return Schedule.forever.pipe(Schedule.tap(() => wait.pipe(Effect.catchCause(() => Effect.sleep(IDLE_RETRY_MS)))));
};

interface BackgroundExec {
  readonly id: string;
  readonly sessionId: string;
  readonly label: string;
  readonly startedAt: string;
  readonly controller: AbortController;
  readonly interrupt: () => void;
  readonly live?: ExecLiveState;
  status: 'running' | 'reporting';
  stopping?: true;
  inspectable: boolean;
  done: Promise<void>;
}

interface InspectorSnapshot {
  readonly id: string;
  readonly sessionId: string;
  readonly label: string;
  readonly startedAt: string;
  readonly endedAt: string;
  expiresAt?: string;
  phase: 'reporting' | 'terminal';
  readonly outcome: BackgroundScriptOutcome;
  rev: number;
  readonly code: string;
  readonly calls: readonly PoCodemodeCall[];
  readonly totalCalls: number;
  readonly lastCallName?: string;
  readonly outputText: string;
  readonly topLevelImageCount: number;
  readonly logPath?: string;
  readonly approvals?: readonly InspectApprovalView[];
  readonly rejections?: readonly InspectRejectionView[];
  readonly failure?: InspectFailureView;
}

/** The script's first non-empty line, so two scripts can be told apart. */
function scriptLabel(code: string): string {
  const line = code.split('\n').find((candidate) => candidate.trim() !== '') ?? '';
  // safety-cap: UI background script list label bound
  return line.trim().slice(0, MAX_SCRIPT_LABEL);
}

/** Classifies a finished background exec into its rich outcome without breaking legacy status semantics. */
export function classifyScriptOutcome(
  result: PoHeadlessToolResult,
  controllerSignal: AbortSignal,
): BackgroundScriptOutcome {
  const details = (result.details ?? {}) as {
    failure?: { kind?: unknown; reason?: unknown };
    approvals?: readonly unknown[];
    rejections?: readonly { ran?: unknown }[];
  };
  const failureKind = typeof details.failure?.kind === 'string' ? details.failure.kind : undefined;
  const deadline = controllerSignal.reason instanceof ExecDeadlineError;
  if ((controllerSignal.aborted && !deadline) || failureKind === 'aborted') return 'stopped';
  if (deadline || failureKind === 'timeout') return 'timed-out';
  if (result.isError === true) return 'failed';
  if (Array.isArray(details.approvals) && details.approvals.length > 0) return 'approval-pending';
  if (Array.isArray(details.rejections) && details.rejections.some((entry) => entry?.ran === true)) {
    return 'review-failed';
  }
  if (Array.isArray(details.rejections) && details.rejections.some((entry) => entry?.ran === false)) {
    return 'blocked';
  }
  return 'completed';
}

function legacyFinishedStatus(outcome: BackgroundScriptOutcome): 'completed' | 'stopped' | 'failed' | 'timed-out' {
  if (outcome === 'stopped' || outcome === 'timed-out' || outcome === 'failed') return outcome;
  if (outcome === 'review-failed') return 'failed';
  return 'completed';
}

/** The line the transcript shows once a background script ends, in the words its card title uses. */
function finishedNotice(outcome: BackgroundScriptOutcome, label: string): string {
  const name = label.replace(/^\/\/+\s*/u, '') || 'Script';
  const phrase =
    outcome === 'timed-out'
      ? 'timed out'
      : outcome === 'approval-pending'
        ? 'sent for approval'
        : outcome === 'review-failed'
          ? 'failed review'
          : outcome;
  return `Background script ${phrase}: ${name}`;
}

const VERIFY_EFFECTS =
  'Before retrying, check the target state and completed writes or submitted jobs. Repeat only work confirmed incomplete.';

function refused(message: string, kind: 'aborted' | 'permission' | 'validation' = 'permission'): PoHeadlessToolResult {
  const body = message + ' Nothing ran.';
  return {
    ...text(body, true),
    details: {
      bodyUnits: body.length,
      originalBodyUnits: body.length,
      spill: 'none',
      recovery: { status: 'refused', started: false },
      failure: { kind, origin: 'expected', reason: 'ExecRefused' },
    },
  };
}

function text(value: string, isError = false): PoHeadlessToolResult {
  return {
    content: [{ type: 'text', text: value }],
    ...(isError ? { isError: true } : {}),
    details: {
      bodyUnits: value.length,
      originalBodyUnits: value.length,
      spill: 'none',
    },
  };
}

function truncate(value: string, limit: number): string {
  return value.length <= limit ? value : `${value.slice(0, limit)}\n[truncated ${value.length - limit} chars]`;
}

function format(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    // Cyclic values and bigints can still be displayed as text.
    return String(value);
  }
}

/** Top-level member names; nested ones show in discover({ namespace }). */
function memberNames(namespace: PoCodemodeNamespace): string[] {
  return [
    ...new Set(
      readCodemodeMembers(namespace)
        .map((member) => member.path)
        .filter((path) => !path.includes('.')),
    ),
  ];
}

function memberCandidates(namespace: PoCodemodeNamespace) {
  const groups = new Map<string, PoCodemodeMember[]>();
  for (const member of readCodemodeMembers(namespace)) {
    const group = groups.get(member.path);
    if (group) group.push(member);
    else groups.set(member.path, [member]);
  }
  return [...groups].map(([path, members]) => ({
    id: namespace.name + '.' + path,
    name: namespace.name + ' ' + path,
    doc: members.map(({ summary }) => summary).join(' '),
    summary: namespace.summary,
    namespace,
    members,
  }));
}

/** Admit a path only with every overload and its complete type closure. */
function renderContracts(
  hits: readonly (ReturnType<typeof memberCandidates>[number] | { id: string; line: string })[],
  limit: number,
  budget = MAX_DECLARATION_CHARS,
  exact = false,
): string {
  const lines: string[] = [];
  const definitions = new Map<string, Set<string>>();
  const omitted: string[] = [];
  // Count the newline after each block, except the last one.
  let remaining = budget + 1;
  for (const hit of hits) {
    if (lines.length >= limit) {
      omitted.push(hit.id);
      continue;
    }
    const line =
      'line' in hit
        ? hit.line
        : hit.id +
          ': ' +
          hit.members
            .map(({ summary, signature }) => (summary ? '/** ' + summary + ' */ ' : '') + signature)
            .join('\n  ');
    const header = 'namespace' in hit ? '// Types for ' + hit.namespace.name : '';
    const known = definitions.get(header) ?? new Set<string>();
    const extra =
      'namespace' in hit ? resolveCodemodeTypes(hit.namespace, hit.members).filter((type) => !known.has(type)) : [];
    const size =
      line.length +
      1 +
      (extra.length && !known.size ? header.length + 1 : 0) +
      extra.reduce((sum, type) => sum + type.length + 1, 0);
    const reserve = lines.length + 1 < hits.length ? CONTINUATION_CHARS : 0;
    if (size + reserve > remaining) {
      omitted.push(hit.id);
      continue;
    }
    remaining -= size;
    lines.push(line);
    if (extra.length) {
      for (const type of extra) known.add(type);
      definitions.set(header, known);
    }
  }
  for (const [header, types] of definitions) lines.push(header, ...types);
  if (omitted.length) {
    const available = remaining - 1;
    const fallback =
      'Contract exceeds the discovery budget. Check the namespace guide or declaration source before use.';
    const hint = exact ? fallback : "Look up one with discover({ query: '" + omitted[0] + "' }).";
    const names: string[] = [];
    let space = available - hint.length - 40;
    for (const id of omitted) {
      space -= id.length + 2;
      if (space < 0) break;
      names.push(id);
    }
    if (names.length) {
      const more = names.length === omitted.length ? '' : ' and ' + (omitted.length - names.length) + ' more';
      lines.push('Omitted: ' + names.join(', ') + more + '. ' + hint);
    } else {
      lines.push(
        exact ? fallback : 'Omitted ' + omitted.length + ' matches. Narrow the query or search by exact path.',
      );
    }
  }
  return lines.join('\n');
}
function editDistance(left: string, right: string): number {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let row = 0; row < left.length; row += 1) {
    const current = [row + 1];
    for (let column = 0; column < right.length; column += 1) {
      current.push(
        Math.min(
          previous[column + 1] + 1,
          current[column] + 1,
          previous[column] + (left[row] === right[column] ? 0 : 1),
        ),
      );
    }
    previous = current;
  }
  return previous[right.length];
}

// Classify stable identifiers only, never text that may contain arguments.
function memberFailure(code?: string): { code: string; kind: string; reason?: string; message: string } | undefined {
  switch (code) {
    case 'invalid_args':
    case 'invalid_arguments':
    case 'invalid_request':
    case 'EINVAL':
    case 'ERR_INVALID_ARG_TYPE':
    case 'ERR_INVALID_ARG_VALUE':
    case 'member/invalid_args':
      return { code: 'member/invalid_args', kind: 'validation', message: 'Invalid arguments.' };
    case 'ENOENT':
    case 'not_found':
    case 'resource_not_found':
    case 'member/not_found':
      return {
        code: 'member/not_found',
        kind: 'not_found',
        message: 'Resource not found. Check the identifier or path with a read-only lookup.',
      };
    case 'EACCES':
    case 'EPERM':
    case 'permission_denied':
    case 'member/permission_denied':
      return {
        code: 'member/permission_denied',
        kind: 'permission',
        message: 'Permission denied. Check authorized access before continuing.',
      };
    case 'capability_unavailable':
    case 'member/capability_unavailable':
      return {
        code: 'member/capability_unavailable',
        kind: 'unavailable',
        message: 'Capability unavailable. Call discover() to check available capabilities.',
      };
    default:
      return FILE_FAILURES.find((entry) => entry.code === code);
  }
}

/** Member signature hint for a member/invalid_args failure, from the caller's in-scope namespace views. */
function argumentHint(operation: string | undefined, namespaces: readonly PoCodemodeNamespace[]): string {
  for (const ns of namespaces) {
    const member = readCodemodeMembers(ns).find((m) => m.callable && ns.name + '.' + m.path === operation);
    // safety-cap: inline declaration signature hint bound
    if (member) return ' Check arguments against ' + ns.name + '.' + member.signature.slice(0, 500) + '.';
  }
  return ' Check the argument types with discover().';
}

const SANDBOX_GLOBAL_HINTS: Readonly<Record<string, string>> = {
  fs: " Use the `files` namespace or `await import('node:fs/promises')`.",
  path: " Use `await import('node:path')`.",
  require: ' Use dynamic `await import(...)` instead of `require`.',
  setTimeout: ' Use `await sleep(ms)` instead of `setTimeout`.',
  setInterval: ' Use a loop with `await sleep(ms)` instead of `setInterval`.',
  Buffer: " Use `Uint8Array` / `TextEncoder` / `TextDecoder`, or `await import('node:buffer')`.",
  process: ' `process` is not available in the exec sandbox.',
  fetch: ' `fetch` is not available in the exec sandbox; use a web, page, or browser namespace if available.',
};

const BARE_NODE_BUILTINS: readonly string[] = [
  'assert',
  'buffer',
  'child_process',
  'crypto',
  'events',
  'http',
  'https',
  'net',
  'os',
  'querystring',
  'readline',
  'stream',
  'string_decoder',
  'timers',
  'timers/promises',
  'url',
  'util',
  'zlib',
];

function suggestName(
  name: string,
  message: string,
  namespaces: readonly PoCodemodeNamespace[],
  callerToolNames?: readonly string[],
): string {
  if (name === 'ReferenceError') {
    const guess = /^'?([A-Za-z_$][\w$]*)'? is not defined$/u.exec(message)?.[1];
    if (guess === undefined) return '';
    if (callerToolNames === undefined || callerToolNames.includes(guess)) {
      const match = namespaces.find((entry) =>
        readCodemodeMembers(entry).some((member) => member.path === guess && member.callable),
      );
      if (match) return ` Use \`${match.name}.${guess}\` inside exec.`;
    }
    const sandboxHint = SANDBOX_GLOBAL_HINTS[guess];
    if (sandboxHint !== undefined && !namespaces.some((entry) => entry.name === guess)) {
      return sandboxHint;
    }
    const near = namespaces
      .map((namespace) => ({ name: namespace.name, distance: editDistance(guess, namespace.name) }))
      .filter(({ distance }) => distance > 0 && distance <= 2)
      .sort((left, right) => left.distance - right.distance)[0];
    return near === undefined ? '' : ` Did you mean \`${near.name}\`?`;
  }
  // QuickJS says only "not a function", so only V8 names the member.
  const call = name === 'TypeError' ? /^([A-Za-z_$][\w$]*)\.([\w$.]+) is not a function$/u.exec(message) : null;
  const namespace = call === null ? undefined : namespaces.find((candidate) => candidate.name === call[1]);
  if (call === null || namespace === undefined) return '';
  const members = readCodemodeMembers(namespace);
  const exact = members.find((member) => member.path === call[2]);
  if (exact?.callable) return '';
  const closest = members
    .filter((member) => member.callable && (!callerToolNames || callerToolNames.includes(member.path)))
    .map((member) => ({ path: member.path, distance: editDistance(call[2], member.path) }))
    .sort((left, right) => left.distance - right.distance)
    .slice(0, 3)
    .map(({ path }) => `\`${namespace.name}.${path}\``);
  const correction = exact ? ' This member is a value, not a function. Read it without parentheses.' : '';
  return (
    correction +
    (closest.length === 0 ? ' Check available members with discover().' : ` Did you mean ${closest.join(', ')}?`)
  );
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

const outputEncoder = new TextEncoder();
const MAX_CAPTURED_OUTPUT_BYTES = 2 * 1024 * 1024;

/** Collects what a script prints and the images it returns, within the output caps. */
function createOutput(onMutate?: () => void) {
  const lines: string[] = [];
  const images: { data: string; mimeType: string }[] = [];
  let imageBytes = 0;
  let outputBytes = 0;
  let outputTruncated = false;
  const pushLine = (entry: string): void => {
    if (outputTruncated) return;
    const entryBytes = outputEncoder.encode(entry).byteLength;
    if (outputBytes + entryBytes > MAX_CAPTURED_OUTPUT_BYTES) {
      outputTruncated = true;
      lines.push('[note] Console output truncated after reaching the 2 MiB capture ceiling.');
      onMutate?.();
      return;
    }
    outputBytes += entryBytes;
    lines.push(entry);
    onMutate?.();
  };
  const log =
    (level: string) =>
    (...args: unknown[]) => {
      if (outputTruncated) return;
      const line = args.map(format).join(' ');
      pushLine(level === 'log' || level === 'info' ? line : `[${level}] ${line}`);
    };
  const seenNotes = new Set<string>();
  const note = (message: string): void => {
    const normalized = message.trim();
    if (normalized.length === 0 || seenNotes.has(normalized)) return;
    seenNotes.add(normalized);
    pushLine(`[note] ${normalized}`);
  };
  /** Why an image cannot join this run's output, checked before anything is counted, so a refusal costs nothing. */
  const refusal = (data: string, mime: string): Error | undefined => {
    if (images.length >= MAX_IMAGES) return new RangeError(`An exec run returns at most ${MAX_IMAGES} images.`);
    if (imageBytes + Math.ceil((data.length * 3) / 4) > MAX_IMAGE_BYTES)
      return new RangeError('Images from one exec run exceed 5 MB.');
    const invalid = invalidImageReason(data, mime);
    return invalid === undefined ? undefined : new TypeError(`image() rejected an undecodable image: ${invalid}.`);
  };
  const push = (data: string, mimeType: string): void => {
    imageBytes += Math.ceil((data.length * 3) / 4);
    images.push({ data, mimeType });
    onMutate?.();
  };
  const addImage = (input: unknown, mimeType?: unknown): void => {
    if (typeof input === 'object' && input !== null && 'images' in input && Array.isArray(input.images)) {
      for (const image of input.images) addImage(image);
      return;
    }
    let data: string;
    let mime = typeof mimeType === 'string' ? mimeType : DEFAULT_IMAGE_MIME;
    if (typeof input === 'string')
      data = input.replace(/^data:([^;]+);base64,/u, (_match, type: string) => ((mime = type), ''));
    else if (ArrayBuffer.isView(input))
      data = bytesToBase64(new Uint8Array(input.buffer, input.byteOffset, input.byteLength));
    else if (typeof input === 'object' && input !== null && 'data' in input && typeof input.data === 'string') {
      data = input.data;
      if ('mimeType' in input && typeof input.mimeType === 'string') mime = input.mimeType;
    } else throw new TypeError('image() takes base64 text, bytes, or { data, mimeType }.');
    const error = refusal(data, mime);
    if (error !== undefined) throw error;
    push(data, mime);
  };
  /** A namespace's image for the model: the same limits as image(), but a refusal is a note and a warning, not a throw. */
  const emitImage = ({ data, mimeType }: { readonly data: string; readonly mimeType: string }) => {
    const error = refusal(data, mimeType);
    if (error === undefined) {
      push(data, mimeType);
      return { emitted: true } as const;
    }
    const warning = `Image not shown to the model: ${error.message}`;
    note(warning);
    return { emitted: false, warning } as const;
  };
  const console = { log: log('log'), info: log('info'), warn: log('warn'), error: log('error'), debug: log('debug') };
  return { console, note, addImage, emitImage, lines, images };
}

/** The session's active domains; every registered domain when the host reports none. */
function activeDomains(execution: PoHeadlessExecutionContext | undefined): readonly string[] | undefined {
  return execution?.selection?.domains;
}

/** A JSON copy of `value`, or undefined when it does not serialise or is larger than `limit` characters. */
function bounded<T>(value: T, limit: number): T | undefined {
  try {
    const json = JSON.stringify(value);
    return json !== undefined && json.length <= limit ? (JSON.parse(json) as T) : undefined;
  } catch {
    // Omit non-JSON metadata rather than fail an already executed tool call.
    return undefined;
  }
}

/** What the recorded pictures of one run may still take, under the same limits as image(). */
interface ImageBudget {
  count: number;
  bytes: number;
}

/**
 * The call as it is kept in the transcript: text clipped, pictures kept while the run's
 * budget lasts (a note says when one was not), args and details dropped when large.
 */
function recordedCall(call: PoCodemodeCall, budget: ImageBudget): PoCodemodeCall {
  const content = (call.result?.content ?? []).flatMap((block): PoHeadlessContent[] => {
    const { type, text, data, mimeType } = (block ?? {}) as Record<string, unknown>;
    if (type === 'text' && typeof text === 'string') return [{ type: 'text', text: truncate(text, MAX_RECORDED_TEXT) }];
    if (type !== 'image' || typeof data !== 'string' || typeof mimeType !== 'string') return [];
    const bytes = Math.ceil((data.length * 3) / 4);
    if (budget.count >= MAX_IMAGES || budget.bytes + bytes > MAX_IMAGE_BYTES) {
      return [{ type: 'text', text: `[picture not kept: one exec run keeps at most ${MAX_IMAGES} pictures, 5 MB]` }];
    }
    budget.count += 1;
    budget.bytes += bytes;
    return [{ type: 'image', data, mimeType }];
  });
  const details = bounded(call.result?.details, MAX_RECORDED_JSON);
  if (call.result?.details !== undefined && details === undefined)
    content.push({ type: 'text', text: `[details not kept: larger than ${MAX_RECORDED_JSON} characters]` });
  return {
    name: call.name,
    tool: call.tool,
    args:
      bounded(call.args, MAX_RECORDED_JSON) ??
      (call.name.startsWith('files.') && typeof call.args.path === 'string'
        ? (bounded({ path: call.args.path }, MAX_RECORDED_JSON) ?? {})
        : {}),
    ok: call.ok,
    ms: Math.max(0, Math.round(call.ms)),
    ...(call.error === undefined ? {} : { error: truncate(call.error, MAX_RECORDED_TEXT) }),
    ...(call.result === undefined ? {} : { result: { content, ...(details === undefined ? {} : { details }) } }),
  };
}

/** A gated member call recorded for the person's approval during one exec run. */
interface PendingApproval {
  readonly approvalId: string;
  readonly name: string;
  /** A hook's grant: approving lets the agent repeat the call once instead of replaying it. */
  readonly repeat?: true;
  readonly reason?: string;
}

interface OperationRejection {
  readonly operation: string;
  readonly callId: string;
  readonly code?: string;
  readonly ran: boolean;
  readonly reason: string;
  readonly notes: readonly string[];
}

function rejectedMessage(rejection: OperationRejection): string {
  const { operation, code, ran, reason, notes } = rejection;
  const effect = ran ? 'The call ran; its effects remain.' : 'Nothing ran.';
  return (
    `[${ran ? 'failed review' : 'blocked'}] ${operation}${code === undefined ? '' : ` (${code})`}: ${reason}` +
    (reason.endsWith(effect) ? '' : ` ${effect}`) +
    (notes.length ? `\n${notes.join('\n')}` : '')
  );
}

function captureResult(result: PoHeadlessToolResult) {
  // Only toResult and refused construct these details. Do not spread them into a span.
  const details = result.details as
    | { failure?: ExecCause & { kind: string }; recovery?: { status: string } }
    | undefined;
  const failure = details?.failure;
  if (!failure)
    return Effect.as(Effect.annotateCurrentSpan('codemode.outcome', details?.recovery?.status ?? 'ok'), result);
  return Effect.fail(
    new ExecFailed({
      origin: failure.origin,
      kind: failure.kind,
      ...(failure.operation ? { operation: failure.operation } : {}),
      ...(failure.code ? { code: failure.code } : {}),
    }),
  );
}

function annotateFailure(error: ExecFailed | ExecCapacity | ExecHostFailure) {
  if (error._tag !== 'ExecFailed')
    return Effect.annotateCurrentSpan({
      'codemode.outcome': 'refused',
      'failure.origin': error._tag === 'ExecCapacity' ? 'expected' : 'internal',
      'failure.code': error._tag,
    });
  return Effect.annotateCurrentSpan({
    'codemode.outcome': 'failed',
    'failure.kind': error.kind,
    'failure.origin': error.origin,
    ...(error.operation ? { 'failure.operation': error.operation } : {}),
    ...(error.code ? { 'failure.code': error.code } : {}),
  });
}

async function toResult(
  result: PoIsolateResult,
  output: ReturnType<typeof createOutput>,
  spill: {
    readonly eligible: boolean;
    readonly saveLog?: (text: string) => Promise<string | undefined>;
  },
  scriptFile: ScriptFile | undefined,
  calls: readonly PoCodemodeCall[],
  files: Record<'read' | 'written' | 'edited', Set<string>>,
  approvals: readonly PendingApproval[] = [],
  rejections: readonly OperationRejection[] = [],
  namespaces: readonly PoCodemodeNamespace[] = [],
  callerToolNames?: readonly string[],
  cause?: ExecCause,
  validationHint?: string,
  /** Whether run_script can rerun the saved file on this host. */
  rerun = false,
): Promise<PoHeadlessToolResult> {
  const pending =
    !result.ok && result.error.kind === 'error' && result.error.name === 'ApprovalPendingError' && approvals.length > 0;
  const error = result.ok ? undefined : result.error;
  const interrupted = error?.kind === 'timeout' || error?.kind === 'aborted';
  const terminal: ExecCause | undefined = interrupted
    ? { origin: 'unresolved' }
    : error?.kind === 'compile'
      ? { origin: 'script' }
      : cause;
  const script = terminal?.origin === 'script';
  const member = memberFailure(terminal?.code);
  const invalidArgs = member?.code === 'member/invalid_args';
  const invalidPatch = !interrupted && cause?.code === 'operation/invalid-args';
  const suggestion =
    script && error ? suggestName(error.name, error.message.split('\n')[0]!, namespaces, callerToolNames) : '';
  const bodyParts: string[] = [];
  if (output.lines.length > 0) {
    bodyParts.push(output.lines.join('\n'));
  }
  if (result.ok) {
    if (ArrayBuffer.isView(result.value)) {
      bodyParts.push('The script returned bytes. Pass them to image(data, mimeType) instead.');
    } else if (result.value !== undefined) {
      bodyParts.push(format(result.value));
    }
  } else if (!pending) {
    const { kind, name, line } = result.error;
    const message =
      (invalidArgs && terminal ? validationHint : undefined) ?? member?.message ?? stripAnsi(result.error.message);
    const location = line === undefined ? '' : ` (line ${line})`;
    const hint =
      kind === 'timeout'
        ? ' Split the work into smaller exec calls, or raise timeoutMs for long asynchronous work.'
        : invalidPatch
          ? ' A policy hook supplied invalid arguments. Check the hook before repeating the call.'
          : invalidArgs
            ? argumentHint(cause?.operation, namespaces)
            : !script
              ? ''
              : name !== 'ReferenceError'
                ? suggestion
                : message.includes('before initialization')
                  ? ' A local declaration shadows a global of the same name; rename the local.'
                  : `${suggestion} Call discover() to list available namespaces; direct tools are not script globals.`;
    const rerunHint =
      rerun && scriptFile && kind === 'compile'
        ? ` Edit ${scriptFile.path} with files.edit, then rerun it with run_script({ path: '${scriptFile.path}' }).`
        : '';
    bodyParts.push(`${member ? terminal?.operation : name}: ${message}${location}${hint}${rerunHint}`);
  }
  const rawBody = bodyParts.join('\n');
  let spillWarning: string | undefined;
  const saveBody =
    spill.eligible && spill.saveLog !== undefined
      ? async (full: string): Promise<string> => {
          let path: string | undefined;
          try {
            path = await spill.saveLog!(full);
          } catch (saveError) {
            spillWarning = truncate(`Could not save the full result: ${String(saveError)}`, MAX_EXEC_RESULT_CHARS);
            throw saveError;
          }
          if (path === undefined) throw new Error('Log storage unavailable');
          return path;
        }
      : undefined;
  const bounded = await boundToolText({
    text: rawBody,
    maxChars: MAX_EXEC_RESULT_CHARS,
    retain: 'head-tail',
    ...(saveBody === undefined ? {} : { spill: saveBody }),
  });
  const spillStatus: 'none' | 'saved' | 'unavailable' = !bounded.truncated
    ? 'none'
    : bounded.spillPath !== undefined
      ? 'saved'
      : 'unavailable';
  const content: PoHeadlessContent[] = [];
  if (bounded.text.length > 0) content.push({ type: 'text', text: bounded.text });
  const recovery = interrupted
    ? { status: error.kind, started: true, verify: VERIFY_EFFECTS }
    : approvals.length
      ? {
          status: 'pending_approval',
          started: true,
          verify: 'Wait for the approval outcome. Check earlier effects before continuing.',
        }
      : undefined;
  for (const rejection of rejections) content.push({ type: 'text', text: rejectedMessage(rejection) });
  if (approvals.length > 0)
    content.push({
      type: 'text',
      text:
        `Waiting for the person's approval: ${approvals.map((entry) => `${entry.name} (approval ${entry.approvalId})`).join(', ')}. ` +
        (approvals.every((entry) => entry.repeat === true)
          ? 'Once approved, repeat the exact same call once to run it. Keep working meanwhile.'
          : 'Each runs once approved (a hook approval instead lets you repeat the exact call once), and its outcome arrives as a message. Keep working meanwhile.') +
        approvals.flatMap(({ reason }) => (reason === undefined ? [] : [`\n${reason}`])).join(''),
    });
  if (recovery) content.push({ type: 'text', text: recovery.verify });
  if (content.length === 0) content.push({ type: 'text', text: '(no return value)' });
  if (scriptFile !== undefined)
    content.push({ type: 'text', text: `Saved as ${scriptFile.specifier} (${scriptFile.path})` });
  if (bounded.spillPath !== undefined) {
    content.push({ type: 'text', text: `Full result: ${bounded.spillPath}` });
  } else if (spillWarning !== undefined) {
    content.push({ type: 'text', text: spillWarning });
  } else if (bounded.truncated) {
    content.push({
      type: 'text',
      text: 'Full output not saved (subagent / read-only fork / host without log storage).',
    });
  }
  for (const image of output.images) content.push({ type: 'image', data: image.data, mimeType: image.mimeType });
  const details = {
    bodyUnits: bounded.text.length,
    originalBodyUnits: bounded.originalChars,
    spill: spillStatus,
    ...(recovery ? { recovery } : {}),
    ...(scriptFile ? { script: { specifier: scriptFile.specifier, path: scriptFile.path } } : {}),
    ...(!result.ok && !pending
      ? {
          failure: {
            // A compile error or an undefined name is the script's mistake, not the tool's.
            kind:
              result.error.kind === 'compile' ||
              invalidArgs ||
              (script && (result.error.name === 'ReferenceError' || suggestion !== ''))
                ? 'validation'
                : result.error.kind === 'error'
                  ? (member?.kind ?? 'unknown')
                  : result.error.kind,
            // The error class (TypeError, LogQueryError) says why without exporting the message.
            reason: member?.reason ?? member?.code ?? result.error.name,
            ...terminal,
          },
        }
      : {}),
    ...(bounded.spillPath === undefined ? {} : { logPath: bounded.spillPath }),
    ...(calls.length > 0 ? { calls } : {}),
    ...(files.read.size || files.written.size || files.edited.size
      ? { fileOperations: { read: [...files.read], written: [...files.written], edited: [...files.edited] } }
      : {}),
    ...(approvals.length > 0
      ? {
          approvals: approvals.map(({ approvalId, name, repeat }) => ({
            approvalId,
            name,
            ...(repeat ? { repeat } : {}),
          })),
        }
      : {}),
    ...(rejections.length > 0
      ? {
          rejections: rejections.map(({ operation, callId, code, ran }) => ({
            operation,
            callId,
            ...(code === undefined ? {} : { code }),
            ran,
          })),
        }
      : {}),
  };
  return {
    content: content.map((part, index) =>
      part.type === 'text' && index > 0 ? { ...part, text: `\n${part.text}` } : part,
    ),
    ...(Object.keys(details).length > 0 ? { details } : {}),
    ...(result.ok || pending ? {} : { isError: true }),
  };
}

type MemberGate<P> = (
  name: string,
  policy: P,
  call: (args: unknown[]) => unknown,
) => (...args: unknown[]) => Promise<unknown>;

/**
 * A view of `target` whose gated member paths ask before calling the original on its own receiver.
 * An empty null-prototype shadow keeps frozen targets' proxy invariants and stays JSON-shaped.
 */
function gateMembers<P>(
  target: unknown,
  policies: Readonly<Record<string, P>>,
  prefix: string,
  gate: MemberGate<P>,
): object {
  if (typeof target !== 'object' || target === null) {
    throw new Error(`Code-mode member ${prefix} declares approval but is not an object.`);
  }
  const overrides = new Map<PropertyKey, unknown>();
  const nested = new Map<string, Record<string, P>>();
  for (const [path, policy] of Object.entries(policies)) {
    const dot = path.indexOf('.');
    if (dot === -1) {
      const original: unknown = Reflect.get(target, path, target);
      if (typeof original !== 'function') {
        throw new Error(`Code-mode member ${prefix}.${path} declares approval but is not a function.`);
      }
      overrides.set(
        path,
        gate(`${prefix}.${path}`, policy, (args) => Reflect.apply(original, target, args)),
      );
    } else {
      const head = path.slice(0, dot);
      nested.set(head, { ...nested.get(head), [path.slice(dot + 1)]: policy });
    }
  }
  for (const [key, children] of nested) {
    overrides.set(key, gateMembers(Reflect.get(target, key, target), children, `${prefix}.${key}`, gate));
  }
  return memberView(target, (key) => (overrides.has(key) ? overrides.get(key) : Reflect.get(target, key, target)));
}

function memberView(target: object, get: (key: PropertyKey) => unknown): object {
  // An empty shadow keeps frozen target invariants and lets QuickJS enumerate the bound surface.
  return new Proxy(Object.create(null) as object, {
    get: (_shadow, key) => get(key),
    has: (_shadow, key) => Reflect.has(target, key),
    ownKeys: () => Reflect.ownKeys(target),
    getOwnPropertyDescriptor: (_shadow, key) => {
      const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
      if (!descriptor) return undefined;
      return { configurable: true, enumerable: descriptor.enumerable ?? false, writable: false, value: get(key) };
    },
    set: () => false,
    defineProperty: () => false,
    deleteProperty: () => false,
  });
}

/** Review calls on bound objects, not on their returned values. Owners of live results dispatch their own effects. */
function reviewMembers(
  target: object,
  prefix: string,
  sync: ReadonlySet<string>,
  gate: (name: string, call: (args: unknown[]) => unknown, sync: boolean) => (...args: unknown[]) => unknown,
  ancestors: ReadonlyMap<object, object> = new Map(),
): object {
  const cache = new Map<PropertyKey, { original: unknown; value: unknown }>();
  const branch = new Map(ancestors);
  const view = memberView(target, (key) => {
    const original: unknown = Reflect.get(target, key, target);
    if (typeof key !== 'string' || key === 'constructor' || (key in Object.prototype && !Object.hasOwn(target, key)))
      return original;
    const cached = cache.get(key);
    if (cached && Object.is(cached.original, original)) return cached.value;
    const name = `${prefix}.${key}`;
    let value = original;
    if (typeof original === 'function') {
      const call = (args: unknown[]) => Reflect.apply(original, target, args);
      value = gate(name, call, sync.has(name));
    } else if (
      !sync.has(name) &&
      original !== null &&
      typeof original === 'object' &&
      !Array.isArray(original) &&
      (Object.getPrototypeOf(original) === null || Object.prototype.toString.call(original) === '[object Object]')
    ) {
      value = branch.get(original) ?? reviewMembers(original, name, sync, gate, branch);
    }
    cache.set(key, { original, value });
    return value;
  });
  branch.set(target, view);
  return view;
}

/** `name (asks first)` for each gated top-level member, so discover shows which calls wait for the person. */
function gatedLabel(namespace: PoCodemodeNamespace, member: string): string {
  const policies = Object.entries(namespace.approval ?? {}).filter(
    ([path]) => path === member || path.startsWith(`${member}.`),
  );
  if (policies.length === 0) return member;
  return policies.some(([, policy]) => policy.requirement === 'human')
    ? `${member} (needs the person)`
    : `${member} (asks first)`;
}

function inactiveMember(name: string): Error {
  return Object.assign(new Error(`'${name}' is no longer active. Nothing ran.`), {
    code: 'gate/inactive_namespace',
    ran: false,
  });
}

/** Session language and diagnostics, read at use time because both providers may rebind. */
export interface CodemodeToolsLocalization {
  translate(key: string, fallback: string, vars?: Readonly<Record<string, string | number>>): string | undefined;
  readonly logger?: { warn(message: string, detail?: unknown): void };
}

/** `discover` and `exec` for one session, over the namespaces its packages contributed. */
export function createCodemodeTools(
  {
    registry,
    isolate,
    discovery,
    restrictedIsolate,
    scripts,
    npm,
    bashActive,
    deniedImports,
    fs,
    path: injectedPath,
    audit,
    signal: lifecycleSignal,
    onBackgroundChange,
    onBackgroundProgress,
    approval,
    runOperation,
    recordEvent,
    allowBackground = true,
    defaultTimeoutMs,
    maxTimeoutMs,
    environmentBinding,
    approvalBindings: sharedApprovalBindings,
    resources = standaloneResources,
    resourceSession,
  }: CodemodeToolsOptions,
  localization?: CodemodeToolsLocalization,
  effects: CodemodeEffects = standaloneEffects(),
): CodemodeTools {
  const baseHostPath = injectedPath ? toPathModuleLike(injectedPath) : scriptPath;
  const maxDeadlineMs = maxTimeoutMs ?? MAX_EXEC_TIMEOUT_MS;
  const defaultDeadlineMs = Math.min(maxDeadlineMs, defaultTimeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS);
  const resolveDeadline = (timeoutMs?: number): number =>
    Math.min(maxDeadlineMs, Math.max(MIN_EXEC_TIMEOUT_MS, timeoutMs ?? defaultDeadlineMs));
  const t = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
    localization?.translate(key, fallback, vars) ?? translateMessage({}, undefined, key, fallback, vars);
  const logger = localization?.logger;
  const approvalBindings = sharedApprovalBindings ?? new Map<string, PoShellEnvironmentBinding>();
  const recordApprovalBinding = (approvalId: string, binding: PoShellEnvironmentBinding): void => {
    approvalBindings.delete(approvalId);
    approvalBindings.set(approvalId, copyEnvironmentBinding(binding));
    while (approvalBindings.size > MAX_APPROVAL_BINDINGS) {
      const oldest = approvalBindings.keys().next().value;
      if (oldest === undefined) break;
      approvalBindings.delete(oldest);
    }
  };
  const copyEnvironmentBinding = (binding: PoShellEnvironmentBinding): PoShellEnvironmentBinding => ({
    profileId: binding.profileId,
    generation: binding.generation,
  });
  const sameEnvironmentBinding = (left: PoShellEnvironmentBinding, right: PoShellEnvironmentBinding): boolean =>
    left.profileId === right.profileId && left.generation === right.generation;
  const environmentChangedError = () =>
    Object.assign(new Error('Environment changed. Start this action again.'), {
      code: 'gate/cancelled',
      ran: false,
    });
  const captureEnvironmentBinding = async (): Promise<PoShellEnvironmentBinding | undefined> => {
    if (!environmentBinding) return undefined;
    const current = await environmentBinding();
    return current === undefined ? undefined : copyEnvironmentBinding(current);
  };
  const sessionKey = resourceSession ?? Symbol();
  const { runExit } = effects;
  const timers = new Set<Promise<unknown>>();
  const schedule = (ms: number, signal: AbortSignal, publish: () => void) => {
    const timer = runExit(Effect.sleep(ms).pipe(Effect.andThen(Effect.sync(publish))), { signal });
    timers.add(timer);
    void timer.then(() => timers.delete(timer));
  };
  const sleep = async (ms: number, signal: AbortSignal) => {
    const exit = await runExit(Effect.sleep(Math.max(0, ms)), { signal });
    if (Exit.isFailure(exit)) throw new Error('Run ended.');
  };
  // Notifications are lossy; the authoritative state is read only when publishing.
  const paced = (publish: () => void, signal: AbortSignal) => {
    let scheduled = false;
    return () => {
      if (scheduled || signal.aborted) return;
      scheduled = true;
      schedule(UPDATE_INTERVAL_MS, signal, () => {
        scheduled = false;
        if (!signal.aborted) publish();
      });
    };
  };
  let closing = false;
  const lifecycle = new AbortController();
  const ownerSignal = lifecycleSignal ? AbortSignal.any([lifecycle.signal, lifecycleSignal]) : lifecycle.signal;
  const jobs = new Map<string, BackgroundExec>();
  const inspectorSnapshots = new Map<string, InspectorSnapshot>();
  const activeRuns = new Set<Promise<PoHeadlessToolResult>>();
  const shutdownErrors: string[] = [];
  let expiry: AbortController | undefined;
  ownerSignal.addEventListener(
    'abort',
    () => {
      expiry?.abort();
      inspectorSnapshots.clear();
    },
    { once: true },
  );
  const scheduleProgress = onBackgroundProgress ? paced(onBackgroundProgress, ownerSignal) : () => {};

  const scheduleExpiryPurge = (): void => {
    expiry?.abort();
    expiry = undefined;
    if (closing || ownerSignal.aborted) return;
    const now = Date.now();
    let earliest = Infinity;
    for (const snapshot of inspectorSnapshots.values()) {
      if (snapshot.phase !== 'terminal' || snapshot.expiresAt === undefined) continue;
      const at = Date.parse(snapshot.expiresAt);
      if (Number.isFinite(at)) earliest = Math.min(earliest, at);
    }
    if (!Number.isFinite(earliest)) return;
    expiry = new AbortController();
    schedule(Math.max(0, Math.min(earliest - now, 2_147_483_647)), expiry.signal, () => {
      expiry = undefined;
      const current = Date.now();
      let purged = false;
      for (const [id, snapshot] of inspectorSnapshots) {
        if (
          snapshot.phase === 'terminal' &&
          snapshot.expiresAt !== undefined &&
          Date.parse(snapshot.expiresAt) <= current
        ) {
          inspectorSnapshots.delete(id);
          purged = true;
        }
      }
      if (purged && !closing && !ownerSignal.aborted) onBackgroundProgress?.();
      scheduleExpiryPurge();
    });
  };

  const enforceSnapshotBudget = (sessionId: string): void => {
    const owned = [...inspectorSnapshots.values()].filter((snapshot) => snapshot.sessionId === sessionId);
    while (owned.length > MAX_INSPECTOR_SNAPSHOTS) {
      const terminalIndex = owned.findIndex((snapshot) => snapshot.phase === 'terminal');
      const victimIndex = terminalIndex >= 0 ? terminalIndex : 0;
      const [victim] = owned.splice(victimIndex, 1);
      if (!victim) break;
      inspectorSnapshots.delete(victim.id);
      if (victim.phase === 'reporting') {
        const activeJob = jobs.get(victim.id);
        if (activeJob) {
          activeJob.inspectable = false;
          onBackgroundProgress?.();
        }
      }
    }
  };

  const backgroundWork: BackgroundWorkProvider = {
    provider: 'po-codemode-background',
    listActiveWork: () =>
      [...jobs.values()].map(({ id, sessionId, status }) => ({ id, sessionId, status, label: 'Background exec' })),
  };

  const { visible, runner, surface } = createCodemodeSurface({
    registry,
    isolate,
    ...(restrictedIsolate ? { restrictedIsolate } : {}),
  });

  /** The host-owned effect and outputs for one operation, never taken from the namespace's own call. */
  const hostAccess = (access: PoCodemodeAccess | undefined): Pick<PoCodemodeAccess, 'effect' | 'outputs'> => ({
    ...(access?.effect === undefined ? {} : { effect: access.effect }),
    ...(access?.outputs === undefined ? {} : { outputs: access.outputs }),
  });
  /** Drops any effect or outputs a namespace smuggled into its call, so only the host can set them. */
  const withoutAccess = <T extends object>(call: T): T => {
    const { effect: _effect, outputs: _outputs, ...rest } = call as T & { effect?: unknown; outputs?: unknown };
    return rest as T;
  };
  const memberPathOf = (namespace: PoCodemodeNamespace, name: string) =>
    name.startsWith(`${namespace.name}.`) ? name.slice(namespace.name.length + 1) : name;

  /**
   * Fails closed before a bound member runs: the registration must still be live in the bound generation, the
   * member allowed for this caller, and a child's parent must still grant the native op or declarative member.
   * Returns a promise only when a live parent verification is needed.
   */
  const recheckMember = (
    namespace: PoCodemodeNamespace,
    generation: number | undefined,
    name: string,
    execution: PoHeadlessExecutionContext,
    verify = true,
    args?: readonly unknown[],
  ): Promise<void> | undefined => {
    const memberPath = memberPathOf(namespace, name);
    if (
      registry.isActive?.(namespace, memberPath, generation) === false ||
      !memberAllowed(registry, namespace, memberPath, execution)
    )
      throw inactiveMember(name);
    if (isForkReadonly(execution)) {
      if (execution.caller !== 'child' || !execution.restrictedTools) throw inactiveMember(name);
      const native = nativeOperationOf(registry, namespace, memberPath);
      const access = resolveMemberAccess(namespace, memberPath, args ?? []);
      if (access.effect !== 'read') throw inactiveMember(name);
      if (execution.childAllowsEffect && !execution.childAllowsEffect('read')) throw inactiveMember(name);
      if (native !== undefined) {
        if (namespace.name !== 'files' || !FORK_READONLY_FILES_MEMBERS.includes(native)) throw inactiveMember(name);
        if (forkAllowedMembersOf(execution) !== undefined && !forkAllowsMember(execution, 'files', native))
          throw inactiveMember(name);
        if (execution.childAllows?.(native) === false) throw inactiveMember(name);
      } else {
        if (!forkCallerAllowed(access)) throw inactiveMember(name);
        if (!forkAllowsMember(execution, namespace.name, memberPath)) throw inactiveMember(name);
        if (execution.childAllowsMember?.(name) === false) throw inactiveMember(name);
      }
      if (!verify) return undefined;
      const verified =
        native === undefined ? execution.verifyChildMember?.(name) : execution.verifyChildOperation?.(native);
      return verified?.then((ok) => {
        if (ok === false) throw inactiveMember(name);
      });
    }
    if (execution.caller !== 'child') return undefined;
    const native = nativeOperationOf(registry, namespace, memberPath);
    if (native === undefined && execution.childAllowsMember?.(name) === false) throw inactiveMember(name);
    if (native !== undefined && execution.childAllows?.(native) === false) throw inactiveMember(name);
    if (!verify) return undefined;
    const verified =
      native === undefined ? execution.verifyChildMember?.(name) : execution.verifyChildOperation?.(native);
    return verified?.then((ok) => {
      if (ok === false) throw inactiveMember(name);
    });
  };

  // Closed schema: an event outside it, or any other key or value, is dropped, so user text never reaches telemetry.
  const declaredOperation = (name: unknown, namespace?: PoCodemodeNamespace): string => {
    if (typeof name !== 'string') return 'other';
    const dot = name.indexOf('.');
    if (dot < 1 || namespace?.name !== name.slice(0, dot)) return 'other';
    const path = name.slice(dot + 1);
    return readCodemodeMembers(namespace).some((member) => member.path === path) ? name : 'other';
  };
  const oneOf =
    (...values: readonly string[]) =>
    (value: unknown) =>
      typeof value === 'string' && values.includes(value);
  const count = (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value >= 0;
  const EVENTS: Readonly<
    Record<string, Readonly<Record<string, (value: unknown, namespace?: PoCodemodeNamespace) => boolean>>>
  > = {
    'po_codemode.member_call': {
      operation: (value, namespace) => value === 'other' || declaredOperation(value, namespace) === value,
      outcome: oneOf('ok', 'error', 'pending', 'blocked'),
      warning_count: count,
      code: (value, namespace) =>
        typeof value === 'string' &&
        (PO_CODEMODE_CORE_ERROR_CODES.includes(value) || namespace?.errorCodes?.includes(value) === true),
    },
    'po_codemode.background_job': {
      status: oneOf('interrupted'),
      job_id: (value) => typeof value === 'string',
    },
    'po_codemode.search': {
      tool_name: oneOf('discover', 'skills.search'),
      count,
      empty: (value) => typeof value === 'boolean',
    },
    'po_codemode.skill_load': {
      skill: (value, namespace) =>
        typeof value === 'string' &&
        namespace?.skillLoader === true &&
        namespace.skillNames?.().includes(value) === true,
    },
  };
  const recordCodemodeEvent = (
    event: string,
    attributes: Record<string, string | number | boolean>,
    namespace?: PoCodemodeNamespace,
  ): void => {
    const schema = EVENTS[event];
    if (!recordEvent || !schema) return;
    if (
      !Object.entries(attributes).every(([key, value]) => Object.hasOwn(schema, key) && schema[key]!(value, namespace))
    )
      return;
    try {
      recordEvent(event, attributes);
    } catch (error) {
      if (logger) logger.warn('codemode telemetry failed', error);
      else void runExit(warn(`Codemode telemetry failed for ${event}.`));
    }
  };
  const argumentHints = new WeakMap<ExecCause, string>();
  const invokeMember = (
    namespace: PoCodemodeNamespace | undefined,
    name: string,
    perform: () => unknown,
    failures?: WeakMap<object, ExecCause>,
    preflight?: { warningCount?: number; hint?: string },
  ): unknown => {
    if (namespace?.selfDispatch) return perform();
    const operation = declaredOperation(name, namespace);
    const succeeded = (value: unknown) => {
      recordCodemodeEvent(
        'po_codemode.member_call',
        { operation, outcome: 'ok', ...(preflight?.warningCount ? { warning_count: preflight.warningCount } : {}) },
        namespace,
      );
      return value;
    };
    const failed = (error: unknown): never => {
      const thrown = error instanceof Error ? error : new Error(String(error), { cause: error });
      const failure = error as { name?: string; code?: string; ran?: boolean } | null | undefined;
      if (failure?.name === 'ApprovalPendingError') {
        recordCodemodeEvent('po_codemode.member_call', { operation, outcome: 'pending' }, namespace);
      } else {
        const outcome = failure?.ran === false ? 'blocked' : 'error';
        const code = failure?.code;
        const declared = code !== undefined && EVENTS['po_codemode.member_call']?.code?.(code, namespace);
        const safeCode = declared
          ? code
          : (memberFailure(code)?.code ?? (outcome === 'blocked' ? 'hook/blocked' : 'member/internal_error'));
        const expected = ![
          'member/internal_error',
          'gate/service_unavailable',
          'gate/submit_failed',
          'gate/invalid_policy',
        ].includes(safeCode);
        const cause: ExecCause = { origin: expected ? 'expected' : 'internal', operation, code: safeCode };
        if (preflight?.hint) argumentHints.set(cause, preflight.hint);
        failures?.set(thrown, cause);
        recordCodemodeEvent(
          'po_codemode.member_call',
          {
            operation,
            outcome,
            code: safeCode,
          },
          namespace,
        );
      }
      throw thrown;
    };
    try {
      const value = perform();
      // Fluent builders can have a .then(step) method without being async.
      if (value instanceof Promise) return value.then(succeeded, failed);
      return succeeded(value);
    } catch (error) {
      return failed(error);
    }
  };
  const skillLoadName = (input: unknown): string | undefined => {
    const name = (input as { name?: unknown } | null)?.name;
    return typeof name === 'string' && name.trim() !== '' ? name : undefined;
  };
  const recordSkillEvent = <T extends { value: unknown }>(
    name: string,
    args: readonly unknown[],
    done: T,
    namespace?: PoCodemodeNamespace,
  ): T => {
    if (name === 'skills.search' && Array.isArray(done.value)) {
      const hits = done.value.length;
      recordCodemodeEvent('po_codemode.search', { tool_name: 'skills.search', count: hits, empty: hits === 0 });
    } else if (name === 'skills.load' && namespace?.skillLoader === true) {
      const skill = skillLoadName(args[0]);
      if (skill !== undefined) recordCodemodeEvent('po_codemode.skill_load', { skill }, namespace);
    }
    return done;
  };
  const executeCode = async (
    service: PoIsolateService,
    parameters: ExecToolParams,
    signal: AbortSignal | undefined,
    execution: PoHeadlessExecutionContext,
    deadlineMs: number,
    toolCallId: string,
    background = false,
    updates?: ExecUpdates,
    operationSignal?: AbortSignal,
    foreground: ExecForeground = { holds: 0, detached: background },
    launch: ScriptLaunch = EXEC_LAUNCH,
  ): Promise<PoHeadlessToolResult> => {
    if (signal?.aborted) return refused('Script launch was aborted.', 'aborted');
    if (closing || ownerSignal.aborted) return refused('Code mode session is disposing.', 'aborted');
    const controller = new AbortController();
    const runSignal = AbortSignal.any([ownerSignal, controller.signal, ...(signal ? [signal] : [])]);
    const cleanups: (() => void | Promise<void>)[] = [];
    const calls: PoCodemodeCall[] = [];
    foreground.calls = calls;
    const paths = { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() };
    const remember = (target: Set<string>, path: unknown) => {
      if (typeof path !== 'string' || !path.trim() || path.length > MAX_RECORDED_JSON) return;
      const normalized = baseHostPath.resolve(execution.childCwd ?? execution.cwd, path);
      target.delete(normalized);
      target.add(normalized);
      if (target.size > MAX_FILE_PATHS) target.delete(target.values().next().value!);
    };
    const imageBudget: ImageBudget = { count: 0, bytes: 0 };
    const approvals: PendingApproval[] = [];
    const rejections: OperationRejection[] = [];
    const output = createOutput(() => {
      live.revision += 1;
    });
    const live: ExecLiveState = {
      code: parameters.code,
      calls,
      outputLines: output.lines,
      outputImagesCount: () => output.images.length,
      approvals,
      rejections,
      totalCalls: 0,
      revision: 1,
    };
    foreground.live = live;
    let launchBinding: PoShellEnvironmentBinding | undefined;
    try {
      launchBinding = await captureEnvironmentBinding();
    } catch (error) {
      return refused(error instanceof Error ? error.message : 'Could not verify the active environment.', 'validation');
    }
    // ponytail: each update resends every finished call (pictures included, under the run's 5 MB budget), at
    // most twice a second; send only the new calls if long picture-heavy scripts make that heavy.
    const scheduleUpdate = (): void => {
      if (!updates?.send) return;
      updates.notify ??= paced(() => updates.send?.({ content: [], details: { calls: [...calls] } }), runSignal);
      updates.notify();
    };
    const presence = execution.interaction === 'unattended' ? 'unattended' : execution.sessionContext?.interaction;
    const interaction = isUnattended({
      ...(execution.caller === undefined ? {} : { caller: execution.caller }),
      background,
      ...(presence === undefined ? {} : { interaction: presence }),
    })
      ? 'unattended'
      : 'interactive';
    const reject = (
      operation: string,
      callId: string,
      reason: string,
      notes: readonly string[],
      ran: boolean,
      code?: string,
    ): never => {
      const rejection: OperationRejection = {
        operation,
        callId,
        ran,
        reason: truncate(reason, MAX_RECORDED_TEXT),
        notes: notes.length ? [truncate(notes.join('\n'), MAX_RECORDED_TEXT)] : [],
        ...(code === undefined ? {} : { code: truncate(code, 200) }),
      };
      if (rejections.length < MAX_RECORDED_CALLS) rejections.push(rejection);
      throw new OperationRejectedError({
        message: rejectedMessage(rejection),
        operation,
        callId,
        ran,
        ...(code === undefined ? {} : { code }),
      });
    };
    let operations = 0;
    const dispatch = async <T>(
      { name, redactFeedback = (text) => text, ...call }: PoCodemodeOperation,
      perform: (args: readonly unknown[]) => Promise<T>,
      access?: PoCodemodeAccess,
      namespace?: PoCodemodeNamespace,
    ): Promise<{ value: T; notes: readonly string[] }> => {
      runSignal.throwIfAborted();
      if (runOperation === undefined)
        return recordSkillEvent(name, call.args, { value: await perform(call.args), notes: [] }, namespace);
      const callId = `${toolCallId}:${++operations}`;
      let performedArgs: readonly unknown[] = call.args;
      const done = await runOperation<T>(
        {
          ...withoutAccess(call),
          ...hostAccess(access),
          operation: { kind: 'codemode', name },
          callId,
          parentCallId: toolCallId,
          ...(execution.caller === undefined ? {} : { caller: execution.caller }),
          ...(background ? { background } : {}),
          interaction,
        },
        (args) => {
          performedArgs = args;
          runSignal.throwIfAborted();
          return perform(args);
        },
        runSignal,
      );
      const notes = done.notes.map(redactFeedback);
      if (done.status === 'pending') {
        for (const note of notes) run.note?.(note);
        const reason = redactFeedback(done.reason);
        if (launchBinding) recordApprovalBinding(done.approvalId, launchBinding);
        if (approvals.length < MAX_RECORDED_CALLS)
          approvals.push({
            approvalId: done.approvalId,
            name,
            repeat: true,
            reason: truncate(reason, MAX_RECORDED_TEXT),
          });
        throw new ApprovalPendingError({ approvalId: done.approvalId, message: reason });
      }
      if (done.terminate) controller.abort(new Error(`A policy hook ended the run at ${name}.`));
      if (done.status === 'blocked') return reject(name, callId, redactFeedback(done.reason), notes, false, done.code);
      if (done.failure !== undefined)
        return reject(name, callId, redactFeedback(done.failure), notes, true, done.failureCode);
      return recordSkillEvent(name, performedArgs, { value: done.value, notes }, namespace);
    };
    const run: PoCodemodeRun & Required<Pick<PoCodemodeRun, 'operation'>> = {
      source: parameters.code,
      ...(service.liveObjects ? {} : { bounded: true }),
      ...(execution.restrictedTools || isForkReadonly(execution)
        ? {
            child: {
              cwd: execution.childCwd ?? execution.cwd,
              environment: execution.childEnvironment ?? {},
              ...(execution.verifyChildOperation ? { verify: execution.verifyChildOperation } : {}),
              ...(execution.childAllows ? { allows: execution.childAllows } : {}),
            },
          }
        : {}),
      sessionId: execution.sessionId,
      ...(launchBinding ? { environmentBinding: copyEnvironmentBinding(launchBinding) } : {}),
      ...(isForkReadonly(execution)
        ? { caller: 'fork-readonly' as const }
        : execution.caller === undefined
          ? {}
          : { caller: execution.caller }),
      ...(execution.callerToolNames === undefined ? {} : { callerToolNames: execution.callerToolNames }),
      toolCallId,
      ...(background ? { background } : {}),
      interaction,
      ...(operationSignal ? { operationSignal } : {}),
      holdForeground: () => {
        if (foreground.detached)
          throw new Error(
            'This exec run is already in the background, where nobody can answer. Call it from a new exec.',
          );
        foreground.holds += 1;
        let released = false;
        return () => {
          if (released) return;
          released = true;
          foreground.holds -= 1;
        };
      },
      signal: runSignal,
      onDispose: (cleanup) => void cleanups.push(cleanup),
      record: (call) => {
        if (call.ok) {
          if (call.name === 'files.read') remember(paths.read, call.args.path);
          else if (call.name === 'files.write') remember(paths.written, call.args.path);
          else if (call.name === 'files.edit') remember(paths.edited, call.args.path);
        }
        live.totalCalls += 1;
        live.lastCallName = safeCallName(call.name);
        live.revision += 1;
        if (calls.length < MAX_RECORDED_CALLS) calls.push(recordedCall(call, imageBudget));
        scheduleUpdate();
        live.onProgress?.();
      },
      emitImage: (image) =>
        runSignal.aborted ? { emitted: false, warning: 'The exec run has ended.' } : output.emitImage(image),
      note: (message) => {
        if (!runSignal.aborted) output.note(message);
      },
      // ponytail: hook approvals use the run's interaction without the per-call trusted assistant check `gateFor` does for `ask`.
      operation: (call, perform) => dispatch(call, perform),
    };
    // A gated member never pauses the script: a pending request or a refusal is an error the script can catch.
    const gateFor =
      (namespace: PoCodemodeNamespace): MemberGate<PoApprovalPolicy> =>
      (name, policy, call) =>
      async (...args) => {
        // Consult durable trusted assistant state per member call, without changing the run's presence.
        const trustedAssistant =
          policy.requirement === 'ask' && (await execution.isTrustedAssistantSession?.()) === true;
        const gate = await gateApproval({
          policy,
          operation: { kind: 'codemode', name },
          input: args[0],
          arguments: args,
          argumentFormat: 'positional',
          ...(launchBinding ? { environmentBinding: copyEnvironmentBinding(launchBinding) } : {}),
          sessionId: run.sessionId,
          toolCallId,
          ...(execution.caller === undefined ? {} : { caller: execution.caller }),
          background,
          interaction: trustedAssistant ? 'unattended' : interaction,
          service: approval?.(),
          signal: runSignal,
        });
        if (!gate.ok && gate.pending === true) {
          if (launchBinding) recordApprovalBinding(gate.approvalId, launchBinding);
          approvals.push({ approvalId: gate.approvalId, name });
          throw new ApprovalPendingError({ approvalId: gate.approvalId, message: gate.reason });
        }
        if (!gate.ok) throw Object.assign(new Error(gate.reason), { code: gate.code, ran: false });
        if (!registry.list().includes(namespace) || namespace.eligible?.(execution.callerToolNames) === false)
          throw inactiveMember(name);
        if (runSignal.aborted)
          throw Object.assign(new Error(`'${name}' was cancelled. Nothing ran.`), {
            code: 'gate/cancelled',
            ran: false,
          });
        return call(args);
      };
    let scriptFile: ScriptFile | undefined = launch.preparedScript;
    const failures = new WeakMap<object, ExecCause>();
    const argumentWarnings = createArgumentWarningReporter(run.note?.bind(run));
    // Avoid mapping a caught failure to a later exception with identical text.
    let cause: ExecCause = { origin: 'unresolved' };
    const inScope: PoCodemodeNamespace[] = [];
    let result: PoIsolateResult = { ok: true, value: undefined };
    try {
      runSignal.throwIfAborted();
      try {
        if (!scriptFile) {
          const file =
            execution.restrictedTools || isForkReadonly(execution) ? undefined : await scripts?.save(parameters.code);
          if (file) scriptFile = { specifier: file.specifier, path: file.path };
        }
      } catch (error) {
        output.note(`Could not save the script: ${error instanceof Error ? error.message : String(error)}`);
      }
      runSignal.throwIfAborted();
      const globals: Record<string, unknown> = {
        console: output.console,
        image: output.addImage,
        sleep: (ms: number) => sleep(ms, runSignal),
        ...(typeof atob === 'function' ? { atob: (value: string) => atob(value) } : {}),
        ...(typeof btoa === 'function' ? { btoa: (value: string) => btoa(value) } : {}),
        // Isolates without live objects admit functions only; guestSources supplies the value below.
        args: service.liveObjects ? parameters.args : {},
        ...(service.liveObjects
          ? {
              ...(typeof TextEncoder === 'function' ? { TextEncoder } : {}),
              ...(typeof TextDecoder === 'function' ? { TextDecoder } : {}),
              ...(typeof URL === 'function' ? { URL } : {}),
              ...(typeof URLSearchParams === 'function' ? { URLSearchParams } : {}),
              ...(typeof structuredClone === 'function'
                ? {
                    structuredClone: (value: unknown, options?: Parameters<typeof structuredClone>[1]) =>
                      options === undefined ? structuredClone(value) : structuredClone(value, options),
                  }
                : {}),
            }
          : {}),
      };
      if (
        service.liveObjects &&
        parameters.code.includes('Buffer') &&
        !execution.restrictedTools &&
        !isForkReadonly(execution) &&
        execution.mcpSkills === undefined &&
        bashActive?.(execution.callerToolNames)
      ) {
        const loader = npm?.();
        if (loader && !(await deniedImports?.())?.includes('node:buffer') && bashActive(execution.callerToolNames)) {
          runSignal.throwIfAborted();
          // Optional on hosts without native built-ins. Even ArrayBuffer matches the source hint.
          const constructor = await loader.import('node:buffer', { sessionId: run.sessionId, signal: runSignal }).then(
            (module) => module.Buffer,
            () => undefined,
          );
          runSignal.throwIfAborted();
          if (typeof constructor === 'function' && bashActive(execution.callerToolNames)) globals.Buffer = constructor;
        }
      }
      const guestSources: Record<string, string> = {};
      if (!service.liveObjects) {
        const json = JSON.stringify(parameters.args);
        guestSources.args =
          json === undefined
            ? '() => undefined'
            : `() => JSON.parse("${json.replace(/["\\<>\u2028\u2029]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))}")`;
      }
      const deny = new Set<string>();
      for (const { namespace, view, names, hidden } of surface(service, execution)) {
        const generation = registry.generationOf?.(namespace);
        // Per namespace, so host-owned effect and outputs come from this namespace's declared access.
        const operation: PoCodemodeRun['operation'] = async (call, perform) => {
          if (namespace.selfDispatch) await recheckMember(namespace, generation, call.name, execution, true, call.args);
          return dispatch(
            call,
            perform,
            resolveMemberAccess(namespace, memberPathOf(namespace, call.name), call.args),
            namespace,
          );
        };
        const bound = namespace.bind({ ...run, operation });
        try {
          const invoke =
            (name: string, call: (args: unknown[]) => unknown, sync: boolean) =>
            (...args: unknown[]) => {
              const preflight: { warningCount?: number; hint?: string } = {};
              return invokeMember(
                namespace,
                name,
                () => {
                  if (sync) {
                    // Synchronous members keep their contract: live checks only, no awaited parent verification.
                    void recheckMember(namespace, generation, name, execution, false, args);
                    return call(args);
                  }
                  const proceed = () => {
                    if (runOperation === undefined && name !== 'skills.search' && name !== 'skills.load')
                      return call(args);
                    return operation({ name, args }, async (patched) => call([...patched])).then((done) => {
                      for (const note of done.notes) run.note?.(note);
                      return done.value;
                    });
                  };
                  // Async members reject instead of throwing synchronously, and stay synchronous when nothing awaits.
                  let checked: Promise<void> | undefined;
                  try {
                    const parsed = namespace.safeParseArgs?.(memberPathOf(namespace, name), args);
                    if (parsed && !parsed.success) {
                      // safety-cap: bound static namespace validation guidance, not tool output.
                      preflight.hint = parsed.hint.slice(0, 360);
                      throw Object.assign(new TypeError(preflight.hint), { code: 'member/invalid_args', ran: false });
                    }
                    if (parsed?.success) {
                      args = [...parsed.args];
                      preflight.warningCount = parsed.warnings?.length;
                      for (const warning of parsed.warnings ?? []) argumentWarnings.emit(`Warning: ${name} ${warning}`);
                    }
                    checked = recheckMember(namespace, generation, name, execution, true, args);
                  } catch (error) {
                    return Promise.reject(error);
                  }
                  return checked ? checked.then(proceed) : proceed();
                },
                failures,
                preflight,
              );
            };
          // Child bindings may omit projected-out members. Gate every policy still in scope.
          const policies = Object.fromEntries(
            Object.entries(namespace.approval ?? {}).filter(
              ([path]) => !hidden?.some((root) => path === root || path.startsWith(`${root}.`)),
            ),
          );
          const gated = Object.keys(policies).length
            ? gateMembers(bound, policies, namespace.name, gateFor(namespace))
            : bound;
          // Review the call before a member's own approval policy can raise a card.
          const reviewed = namespace.selfDispatch
            ? gated
            : reviewMembers(
                gated,
                namespace.name,
                new Set(namespace.sync?.map((path) => `${namespace.name}.${path}`)),
                invoke,
              );
          globals[namespace.name] = names
            ? Object.fromEntries(names.map((name) => [name, Reflect.get(reviewed, name)]))
            : pruneMembers(reviewed, hidden ?? []);
        } catch (error) {
          // Fail closed: a namespace whose gate cannot be applied is left out of this run.
          output.note(`${namespace.name} is unavailable: ${error instanceof Error ? error.message : String(error)}`);
          continue;
        }
        inScope.push(view);
        if (!service.liveObjects && namespace.guestSource !== undefined)
          guestSources[namespace.name] = namespace.guestSource;
        for (const member of namespace.deny ?? []) deny.add(member);
      }
      result = await service.run({
        lookupScriptCall(name, member) {
          if (!member) return undefined;
          const exact = inScope.find((ns) => ns.name === name);
          if (!exact && Object.hasOwn(globals, name)) return undefined;
          const ns =
            exact ??
            inScope.find(
              (entry) => Math.abs(entry.name.length - name.length) <= 2 && editDistance(name, entry.name) <= 2,
            );
          if (!ns) return undefined;
          const members = readCodemodeMembers(ns).filter((entry) => entry.callable);
          const matches = members.filter((entry) => entry.path === member);
          if (!matches.length && exact) {
            const closest = members
              .filter((entry) => Math.abs(entry.path.length - member.length) <= 2)
              .map((entry) => ({ entry, distance: editDistance(member, entry.path) }))
              .filter(({ distance }) => distance <= 2)
              .sort((a, b) => a.distance - b.distance)[0];
            if (closest) matches.push(closest.entry);
          }
          if (!matches.length) return undefined;
          return { name: ns.name + '.' + matches[0].path, signatures: matches.map((entry) => entry.signature) };
        },
        onUncaught(origin, error) {
          cause =
            origin === 'script'
              ? { origin }
              : ((error instanceof Error ? failures.get(error) : undefined) ?? { origin: 'unresolved' });
        },
        source: parameters.code,
        globals,
        guestSources,
        deadlineMs,
        signal: runSignal,
        deny: [...deny],
        onDiagnostic: output.note,
        resolveImport: async (specifier) => {
          if (execution.restrictedTools || isForkReadonly(execution))
            throw new Error('Imports are unavailable in restricted code mode.');
          const builtin = /^(?:node:)?(fs|fs\/promises|path)$/u.exec(specifier)?.[1];
          if (builtin === 'path') {
            runSignal.throwIfAborted();
            const sessionPath = createSessionPath(baseHostPath, execution.cwd);
            return { kind: 'module', id: 'node:path', exports: { ...sessionPath, default: sessionPath } };
          }
          const files = builtin === undefined ? undefined : fs?.();
          if (files && service.liveObjects) {
            // Host-owned fs writes carry their own effect and outputs; they never resolve as a registry namespace.
            const hostRun: Pick<PoCodemodeRun, 'operation' | 'note'> = {
              note: (message) => run.note?.(message),
              operation: (call, perform) => dispatch(call, perform, FS_ACCESS[call.name]),
            };
            const module = createFsModule(
              files,
              execution.cwd,
              runSignal,
              runExit,
              hostRun,
              (path) => remember(paths.written, path),
              async (report) => {
                const service = audit?.();
                if (!service) return;
                await service.recordCommitted({
                  resource: { kind: 'file', path: report.path },
                  ...(report.previousPath ? { previousResource: { kind: 'file', path: report.previousPath } } : {}),
                  action: report.action,
                  producer: report.producer,
                  mutationKey: report.mutationKey,
                });
              },
              baseHostPath,
            );
            const exports = builtin === 'fs' ? module : { ...(module.promises as object), default: module.promises };
            return { kind: 'module', id: `node:${builtin}`, exports };
          }
          // Never fall back to host fs if the session mapping is unavailable.
          if (builtin !== undefined) throw new Error('Session filesystem imports are not available on this host.');
          const native = specifier.startsWith('node:');
          if (native) {
            if (!service.liveObjects) throw new Error('Node built-ins are not available on this host.');
            if (execution.mcpSkills !== undefined) throw new Error('Remote MCP callers cannot import Node built-ins.');
            if (bashActive?.(execution.callerToolNames) !== true)
              throw new Error('Node built-ins need the bash tool in this session.');
            const denied = await deniedImports?.();
            if (denied?.some((name) => specifier === name || specifier.startsWith(`${name}/`))) {
              throw new Error(`${specifier} is blocked by deniedImports in the po-codemode config.`);
            }
            // Loading config may have yielded across a tool-surface change.
            if (bashActive?.(execution.callerToolNames) !== true)
              throw new Error('Node built-ins need the bash tool in this session.');
          } else if (!specifier.startsWith('npm:')) {
            if (BARE_NODE_BUILTINS.includes(specifier)) {
              throw new Error(`Use 'node:${specifier}' to import the Node built-in module.`);
            }
            if (!scripts) throw new Error('Script imports are not available on this host.');
            return scripts.resolve(specifier, activeDomains(execution), {
              remote: execution.mcpSkills !== undefined,
            });
          } else if (execution.mcpSkills !== undefined) {
            // A remote caller has no host trust: npm packages run with the host's own privileges.
            throw new Error('Remote MCP callers cannot import npm packages.');
          }
          const loader = npm?.();
          if (!loader) {
            throw new Error(
              native ? 'Node built-ins are not available on this host.' : 'npm imports are not available on this host.',
            );
          }
          if (!native && bashActive?.(execution.callerToolNames) !== true)
            throw new Error('npm imports need the bash tool in this session.');
          run.signal.throwIfAborted();
          const started = Date.now();
          try {
            const exports = await loader.import(specifier, { sessionId: run.sessionId, signal: run.signal });
            run.signal.throwIfAborted();
            run.record?.({
              name: 'npm.import',
              tool: 'npm',
              args: { specifier },
              ms: Date.now() - started,
              ok: true,
            });
            return { kind: 'module', id: specifier, exports };
          } catch (error) {
            run.record?.({
              name: 'npm.import',
              tool: 'npm',
              args: { specifier },
              ms: Date.now() - started,
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            });
            throw error instanceof Error ? error : new Error(String(error), { cause: error });
          }
        },
      });
    } catch (error) {
      cause = { origin: 'internal' };
      result = {
        ok: false,
        error: {
          kind: runSignal.aborted ? 'aborted' : 'error',
          name: error instanceof Error ? error.name : 'Error',
          message: `Code mode could not run the script: ${error instanceof Error ? error.message : String(error)}`,
        },
      };
    } finally {
      controller.abort();
      if (signal?.reason instanceof ExecDeadlineError && (result.ok || result.error.kind !== 'timeout')) {
        result = { ok: false, error: { kind: 'timeout', name: 'TimeoutError', message: signal.reason.message } };
      }
      for (const cleanup of cleanups.reverse()) {
        await Promise.resolve()
          .then(cleanup)
          .catch((error: unknown) => {
            const message = truncate(`Code mode cleanup failed: ${String(error)}`, MAX_EXEC_RESULT_CHARS);
            if (ownerSignal.aborted) shutdownErrors.push(message);
            output.note(message);
            if (
              result.ok ||
              (result.error.kind === 'error' && result.error.name === 'ApprovalPendingError' && approvals.length > 0)
            ) {
              cause = { origin: 'internal' };
              result = { ok: false, error: { kind: 'error', name: 'CleanupError', message } };
            }
          });
      }
    }
    // ponytail: save the buffered body once at completion when trimmed. A streaming writer would be needed for live reads.
    const spillEligible = !execution.restrictedTools && !isForkReadonly(execution);
    return toResult(
      result,
      output,
      {
        eligible: spillEligible,
        ...(scripts?.saveLog === undefined ? {} : { saveLog: (text) => scripts.saveLog!(text) }),
      },
      scriptFile,
      calls,
      paths,
      approvals,
      rejections,
      inScope,
      execution.callerToolNames,
      cause,
      argumentHints.get(cause),
      allowBackground && scripts !== undefined && !execution.restrictedTools && !isForkReadonly(execution),
    );
  };

  // ponytail: the cockpit's generic tool item renders both for now; add a poWeb renderer for exec code and images when it earns one.
  // web-plugin-tool-renderers: ignore discover, plain text result
  const discover: CodemodeTools['discover'] = {
    name: 'discover',
    label: 'Discover',
    description:
      'List the code-mode namespaces and reusable scripts you can use from `exec`, show one namespace in full, ' +
      'or search members and scripts.',
    parameters: DiscoverToolSchema,
    promptSnippet: 'List code-mode namespaces and their TypeScript declarations',
    executionMode: 'parallel',
    async execute(_toolCallId, parameters: DiscoverToolParams, _signal, _onUpdate, execution) {
      const bounded = !!execution.restrictedTools || isForkReadonly(execution);
      const service = discovery ? discovery(bounded) : runner(execution);
      if (!service) return refused('Code mode is not available on this host.');
      const namespaces = surface(service, execution).map(({ view }) => view);
      if (parameters.namespace !== undefined) {
        const found = namespaces.find((namespace) => namespace.name === parameters.namespace);
        if (!found) {
          const names = namespaces.map((namespace) => namespace.name).join(', ') || 'none';
          return refused(`Unknown namespace "${parameters.namespace}". Registered: ${names}.`, 'validation');
        }
        const owner = registry.entries?.().find((entry) => entry.name === found.name)?.source;
        const hints = [
          ...(execution.restrictedTools || isForkReadonly(execution)
            ? []
            : [`Guide: ${codemodeGuide(found)} (skills.load)`]),
          ...(owner ? [`Owner: ${owner}`] : []),
          ...namespaces.flatMap(({ discoveryHint }) => (discoveryHint ? [discoveryHint(found.name)] : [])),
        ];
        const prefix = hints.join('\n') + '\n';
        const intro = prefix.length <= MAX_DECLARATION_CHARS - CONTINUATION_CHARS ? prefix : '';
        const budget = MAX_DECLARATION_CHARS - intro.length;
        return text(
          intro +
            (found.declarations.length <= budget
              ? found.declarations
              : renderContracts(memberCandidates(found), Infinity, budget)),
        );
      }
      // Imports need a host with live objects; the edge saves scripts but cannot chain them.
      const listed =
        scripts && service.liveObjects && !execution.restrictedTools && !isForkReadonly(execution)
          ? await scripts.list(
              activeDomains(execution),
              undefined,
              { remote: execution.mcpSkills !== undefined },
              parameters.query === undefined ? MAX_LISTED_SCRIPTS : undefined,
            )
          : [];
      if (parameters.query !== undefined) {
        const candidates = [
          ...namespaces.flatMap(memberCandidates),
          ...listed.map((script) => ({
            id: script.specifier,
            name: script.specifier,
            doc: script.description,
            line: `script ${script.specifier}: ${script.description}`,
          })),
        ];
        const query = parameters.query.trim();
        const exact = candidates.find(({ id }) => id === query);
        const hits = exact ? [exact] : rankText(query, candidates);
        recordCodemodeEvent('po_codemode.search', {
          tool_name: 'discover',
          count: Math.min(hits.length, MAX_QUERY_HITS),
          empty: hits.length === 0,
        });
        return text(
          hits.length > 0
            ? renderContracts(hits, MAX_QUERY_HITS, MAX_DECLARATION_CHARS, !!exact)
            : `No members or scripts match "${parameters.query}".`,
        );
      }
      const sections: string[] = [];
      if (namespaces.length === 0) sections.push('No namespaces are registered in this session.');
      for (const namespace of namespaces) {
        const members = memberNames(namespace).map((member) => gatedLabel(namespace, member));
        sections.push(`- ${namespace.name}: ${namespace.summary}\n  members: ${members.join(', ')}`);
      }
      sections.push(GLOBALS_HELP);
      if (!service.liveObjects) sections.push('This host runs plain JavaScript with JSON-only functions.');
      if (listed.length > 0) {
        sections.push(`Scripts. ${SCRIPTS_HELP}`);
        for (const script of listed.slice(0, MAX_LISTED_SCRIPTS)) {
          sections.push(`- ${script.specifier}${script.description ? `: ${script.description}` : ''}`);
        }
        if (listed.length > MAX_LISTED_SCRIPTS) {
          sections.push(`...and ${listed.length - MAX_LISTED_SCRIPTS} more; use discover({ query }) to search.`);
        }
      }
      if (namespaces.length > 0)
        sections.push("Call discover({ namespace }) for types or discover({ query: 'ns.member' }) for one contract.");
      return text(sections.join('\n'));
    },
  };

  const startCode = (
    parameters: ExecToolParams,
    execution: PoHeadlessExecutionContext,
    toolCallId: string,
    background: boolean,
    toolSignal?: AbortSignal,
    onUpdate?: ExecUpdates['send'],
    launch: ScriptLaunch = EXEC_LAUNCH,
  ) => {
    const startedAt = new Date().toISOString();
    const deadlineMs = execution.restrictedTools
      ? Math.min(REMOTE_MAX_EXEC_TIMEOUT_MS, resolveDeadline(parameters.timeoutMs ?? REMOTE_DEFAULT_EXEC_TIMEOUT_MS))
      : resolveDeadline(parameters.timeoutMs);
    const controller = new AbortController();
    const updates: ExecUpdates = onUpdate ? { send: onUpdate } : {};
    const foreground: ExecForeground = { holds: 0, detached: background };
    const abort = () => controller.abort(toolSignal?.reason);
    if (toolSignal?.aborted) abort();
    else toolSignal?.addEventListener('abort', abort, { once: true });
    const detach = () => {
      foreground.detached = true;
      toolSignal?.removeEventListener('abort', abort);
      delete updates.notify;
      delete updates.send;
    };
    const admitted = Deferred.makeUnsafe<boolean>();
    const admitRun = (started: boolean): void => {
      Deferred.doneUnsafe(admitted, Exit.succeed(started));
    };
    let fiber: Fiber.Fiber<unknown, unknown> | undefined;
    let pending: Promise<PoHeadlessToolResult> | undefined;
    const program = Effect.scoped(
      Effect.gen(function* () {
        const service = runner(execution);
        if (!service) {
          const message = background
            ? 'Background exec requires a code-mode script runner.'
            : 'Code mode is not available on this host.';
          return yield* new ExecHostFailure({ message });
        }
        fiber = yield* Effect.fiber;
        yield* Effect.forkScoped(
          Effect.sleep(deadlineMs).pipe(
            Effect.andThen(
              Effect.sync(() => {
                controller.abort(new ExecDeadlineError({ message: `Script exceeded ${deadlineMs} ms.` }));
              }),
            ),
          ),
          { startImmediately: true },
        );
        admitRun(true);
        pending = executeCode(
          service,
          parameters,
          controller.signal,
          execution,
          deadlineMs,
          toolCallId,
          background,
          updates,
          toolSignal,
          foreground,
          launch,
        );
        const work = pending;
        // Interruption must wait for namespace cleanup before the permit returns.
        return yield* Effect.tryPromise({
          try: () => work,
          catch: (error) =>
            error instanceof ExecHostFailure
              ? error
              : new ExecHostFailure({ message: 'Code mode could not run the script.' }),
        }).pipe(
          Effect.onInterrupt(() =>
            Effect.promise(async () => {
              // Invocation interruption can come from the sender. Only the owner retires siblings.
              controller.abort();
              await work;
            }),
          ),
        );
      }),
    );
    const session = Effect.acquireUseRelease(
      Effect.sync(() => resources.tryAcquireExec(sessionKey)),
      (lease): Effect.Effect<PoHeadlessToolResult, ExecHostFailure | ExecCapacity> => {
        if ('release' in lease) return program;
        const across = lease.scope === 'host' ? ' across sessions' : '';
        return Effect.fail(
          new ExecCapacity({
            message: `This ${lease.scope} already has ${lease.active} exec runs active${across} (current limit: ${lease.limit}). Wait for one to finish.`,
          }),
        );
      },
      (lease) =>
        Effect.sync(() => {
          if ('release' in lease) lease.release();
        }),
    );
    const traced = session.pipe(
      Effect.flatMap(captureResult),
      Effect.tapError(annotateFailure),
      Effect.withSpan('codemode.exec', {
        attributes: { background, deadlineMs, 'tool.call.id': toolCallId, 'tool.name': launch.toolName },
      }),
      // Recover only after the host tracer has observed the typed failure. The script never runs twice.
      Effect.catchTag('ExecFailed', () => Effect.promise(() => pending!)),
    );
    const done = runExit(traced, {
      detached: background || (allowBackground && execution.caller === 'main' && !!execution.session?.admitMessage),
      signal: ownerSignal,
    })
      .then((exit) => {
        if (Exit.isSuccess(exit)) return exit.value;
        if (Cause.hasInterruptsOnly(exit.cause))
          return (
            pending ??
            refused(ownerSignal.aborted ? 'Code mode session is disposing.' : 'Script launch was aborted.', 'aborted')
          );
        const failure = Cause.findErrorOption(exit.cause);
        const message = Option.isSome(failure) ? failure.value.message : 'Code mode could not run the script.';
        if (!pending) return refused(message);
        const body = message + ' ' + VERIFY_EFFECTS;
        return {
          ...text(body, true),
          details: {
            bodyUnits: body.length,
            originalBodyUnits: body.length,
            spill: 'none',
            failure: { kind: 'unknown', origin: 'internal', reason: 'ExecHostFailure' },
            recovery: { status: 'interrupted', started: true, verify: VERIFY_EFFECTS },
          },
        };
      })
      .finally(() => {
        admitRun(false);
        detach();
        activeRuns.delete(done);
      });
    activeRuns.add(done);
    return {
      admitted,
      interrupt: () => fiber?.interruptUnsafe(),
      controller,
      deadlineMs,
      detach,
      done,
      foreground,
      held: () => foreground.holds > 0,
      startedAt,
    };
  };

  const adoptJob = (
    { controller, done, foreground, startedAt, interrupt }: ReturnType<typeof startCode>,
    label: string,
    execution: PoHeadlessExecutionContext,
  ): PoHeadlessToolResult => {
    const id = crypto.randomUUID();
    const complete = execution.session.bindCompletion?.();
    let delivery: Promise<void> | undefined;
    let terminalMessage: Parameters<NonNullable<typeof complete>>[0] | undefined;
    const requestId = `po-codemode-finished:${execution.sessionId}:${id}`;
    const live = foreground.live;
    if (live) {
      live.onProgress = scheduleProgress;
      if (live.totalCalls > 0) scheduleProgress();
    }
    const job: BackgroundExec = {
      id,
      sessionId: execution.sessionId,
      label,
      startedAt,
      controller,
      interrupt,
      ...(live ? { live } : {}),
      status: 'running',
      inspectable: live !== undefined,
      done: Promise.resolve(),
    };
    jobs.set(id, job);
    // Admit reporting before the tool returns its ID. A continuation on done alone
    // would inherit the released tool request and could no longer enter the host.
    const report = Effect.promise(() => done).pipe(
      Effect.flatMap((result) => {
        if (ownerSignal.aborted) return Effect.void;
        const endedAt = new Date().toISOString();
        const outcome = classifyScriptOutcome(result, controller.signal);
        const status = legacyFinishedStatus(outcome);
        const details = (result.details ?? {}) as {
          logPath?: unknown;
          approvals?: readonly { approvalId?: unknown; name?: unknown; repeat?: unknown; reason?: unknown }[];
          rejections?: readonly { operation?: unknown; code?: unknown; ran?: unknown }[];
          failure?: { kind?: unknown; reason?: unknown };
        };
        const resultOutputText = result.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n');
        const resultTopImages = result.content.filter((part) => part.type === 'image').length;
        const rev = (live?.revision ?? 1) + 1;
        if (live) live.revision = rev;
        const adoptedSnapshot: InspectorSnapshot = {
          id,
          sessionId: execution.sessionId,
          label,
          startedAt,
          endedAt,
          phase: 'reporting',
          outcome,
          rev,
          code: live?.code ?? '',
          calls: [...(live?.calls ?? [])],
          totalCalls: live?.totalCalls ?? 0,
          ...(live?.lastCallName === undefined ? {} : { lastCallName: live.lastCallName }),
          outputText: resultOutputText,
          topLevelImageCount: Math.max(live?.outputImagesCount() ?? 0, resultTopImages),
          ...(typeof details.logPath === 'string' ? { logPath: details.logPath } : {}),
          ...(live && live.approvals.length > 0
            ? {
                approvals: live.approvals.map((entry) => ({
                  approvalId: entry.approvalId,
                  name: entry.name,
                  ...(entry.repeat ? { repeat: true } : {}),
                  ...(entry.reason === undefined ? {} : { reason: entry.reason }),
                })),
              }
            : Array.isArray(details.approvals) && details.approvals.length > 0
              ? {
                  approvals: details.approvals.flatMap((entry) =>
                    typeof entry.approvalId === 'string' && typeof entry.name === 'string'
                      ? [
                          {
                            approvalId: entry.approvalId,
                            name: entry.name,
                            ...(entry.repeat === true ? { repeat: true } : {}),
                            ...(typeof entry.reason === 'string' ? { reason: entry.reason } : {}),
                          },
                        ]
                      : [],
                  ),
                }
              : {}),
          ...(Array.isArray(details.rejections) && details.rejections.length > 0
            ? {
                rejections: details.rejections.flatMap((entry) =>
                  typeof entry.operation === 'string' && typeof entry.ran === 'boolean'
                    ? [
                        {
                          operation: entry.operation,
                          ...(typeof entry.code === 'string' ? { code: entry.code } : {}),
                          ran: entry.ran,
                        },
                      ]
                    : [],
                ),
              }
            : {}),
          ...(details.failure && typeof details.failure.kind === 'string' && typeof details.failure.reason === 'string'
            ? { failure: { kind: details.failure.kind, reason: details.failure.reason } }
            : {}),
        };
        inspectorSnapshots.set(id, adoptedSnapshot);
        enforceSnapshotBudget(execution.sessionId);
        job.status = 'reporting';
        job.inspectable = inspectorSnapshots.has(id);
        onBackgroundChange?.();
        const message = {
          type: 'po-codemode-finished',
          text: `Background exec ${id} ${status}.\n${resultOutputText}`,
          display: true,
          details: { id, status, outcome, result, notice: finishedNotice(outcome, label) },
        };
        let warned = false;
        const admission = Effect.tryPromise({
          try: async () => {
            if (!complete) return execution.session.admitMessage!(message, 'steer', requestId);
            terminalMessage = message;
            delivery = Promise.resolve().then(() => complete(message, requestId));
            await delivery;
          },
          catch: (error) => String(error),
        }).pipe(
          Effect.tapError((error) =>
            Effect.gen(function* () {
              if (warned || ownerSignal.aborted) return;
              warned = true;
              const key = 'codemode.notice.completionRetry';
              const fallback = 'Background exec completion admission failed; retrying: {error}';
              yield* Effect.tryPromise({
                try: async () =>
                  execution.client.notify({
                    body: t(
                      'codemode.notice.completionRetry',
                      'Background exec completion admission failed; retrying: {error}',
                      { error },
                    ),
                    localization: { body: { key, fallback, vars: { error } } },
                    level: 'warning',
                  }),
                catch: (cause) => (cause instanceof Error ? cause.name : typeof cause),
              }).pipe(
                Effect.catch((error) => {
                  const message = 'Could not deliver the background exec completion retry warning.';
                  if (!logger) return warn(`${message} Job ${id}: ${error}`);
                  return Effect.sync(() => logger.warn(message, { sessionId: execution.sessionId, jobId: id, error }));
                }),
                Effect.forkChild({ startImmediately: true }),
              );
            }),
          ),
          Effect.retry(idleRetrySchedule(execution.session)),
        );
        return ownerSignal.aborted ? Effect.void : admission;
      }),
      Effect.map(() => {
        const snapshot = inspectorSnapshots.get(id);
        if (!ownerSignal.aborted && snapshot) {
          snapshot.phase = 'terminal';
          snapshot.expiresAt = new Date(Date.now() + RECENT_SCRIPT_TTL_MS).toISOString();
          snapshot.rev += 1;
          scheduleExpiryPurge();
        }
      }),
    );
    job.done = runExit(report, { signal: ownerSignal, detached: true })
      .then(() => undefined)
      .finally(() => {
        // Retirement can interrupt the retry delay or an in-flight admission. Reuse
        // the original report and identity without waiting for a replacement host.
        if (complete && !execution.session.admissionSignal?.aborted) {
          const recover = async () => {
            if (execution.session.admissionSignal?.aborted) return;
            await complete(
              terminalMessage ?? {
                type: 'po-codemode-finished',
                text: `Background exec ${id} lost its reporting context. ${VERIFY_EFFECTS}`,
                display: true,
                details: { id, status: 'interrupted' },
              },
              requestId,
            );
          };
          void (delivery ? delivery.catch(recover) : recover()).catch((error: unknown) =>
            logger?.warn('Interrupted exec completion pending', { requestId, error }),
          );
        }
        if (live) live.onProgress = undefined;
        jobs.delete(id);
        if (inspectorSnapshots.get(id)?.phase === 'reporting') inspectorSnapshots.delete(id);
        onBackgroundChange?.();
      });
    onBackgroundChange?.();
    const calls = foreground.calls ?? [];
    const body = JSON.stringify({ id });
    return {
      ...text(body),
      details: {
        id,
        bodyUnits: body.length,
        originalBodyUnits: body.length,
        spill: 'none',
        ...(calls.length > 0 ? { calls: [...calls] } : {}),
      },
    };
  };

  const startBackground = async (
    toolCallId: string,
    parameters: ExecToolParams,
    signal: AbortSignal | undefined,
    execution: PoHeadlessExecutionContext,
    launch: ScriptLaunch = EXEC_LAUNCH,
  ): Promise<PoHeadlessToolResult> => {
    if (execution.caller === 'child' || isForkReadonly(execution))
      return refused('background is for the main agent only. Omit background.', 'validation');
    if (signal?.aborted) return refused('Background exec launch was aborted.', 'aborted');
    if (closing || ownerSignal.aborted) return refused('Code mode session is disposing.', 'aborted');
    if (!execution.session?.admitMessage)
      return refused('This session cannot admit background exec completion messages.');
    const run = startCode(parameters, execution, toolCallId, true, undefined, undefined, launch);
    const started = await runExit(Deferred.await(run.admitted), { signal: ownerSignal });
    if (Exit.isFailure(started) || !started.value || ownerSignal.aborted) return run.done;
    return adoptJob(run, scriptLabel(parameters.code), execution);
  };
  /** Runs one script in the foreground and promotes an eligible main-agent run to a background job after 30 seconds. */
  const launchScriptRaw = async (
    toolCallId: string,
    parameters: ExecToolParams,
    signal: AbortSignal | undefined,
    onUpdate: ExecUpdates['send'] | undefined,
    execution: PoHeadlessExecutionContext,
    launch: ScriptLaunch,
  ): Promise<PoHeadlessToolResult> => {
    if (parameters.background === true) {
      if (!allowBackground) return refused('Background execution is not available in remote code mode.');
      return startBackground(toolCallId, parameters, signal, execution, launch);
    }
    const run = startCode(parameters, execution, toolCallId, false, signal, onUpdate, launch);
    if (
      !allowBackground ||
      execution.caller !== 'main' ||
      isForkReadonly(execution) ||
      !execution.session?.admitMessage ||
      run.deadlineMs <= FOREGROUND_WAIT_MS
    )
      return run.done;
    const waiting = new AbortController();
    const waitSignal = AbortSignal.any([ownerSignal, run.controller.signal, waiting.signal]);
    try {
      const result = await Promise.race([run.done, sleep(FOREGROUND_WAIT_MS, waitSignal).catch(() => undefined)]);
      if (result !== undefined) return result;
      if (waitSignal.aborted) return run.done;
      // ponytail: a run held at the 30-second mark stays in the foreground until it ends, even after the hold
      // is released; re-arm the timer on release if scripts start doing long work after a review.
      if (run.held()) return run.done;
      run.detach();
      return adoptJob(run, scriptLabel(parameters.code), execution);
    } finally {
      waiting.abort();
    }
  };
  const execDescription = [
    ...(allowBackground
      ? [
          'Run a TypeScript script inside the Po server with live namespace objects in scope.',
          'It runs with full server trust. Keep each call to one logical step.',
          'After 30 seconds, an eligible main-agent run continues in the background and returns its ID, unless a member is waiting on the person. A completion message follows; do not poll.',
          'Pass background: true (main agent only) to get the ID at once for long work; end the turn rather than polling.',
        ]
      : [
          'Run a plain JavaScript script in a bounded foreground QuickJS sandbox with JSON-only namespace functions.',
          'Keep each call to one logical step. Background execution, Node built-ins, and import() are not available.',
        ]),
    GLOBALS_HELP,
    ...(allowBackground && scripts ? [`On live-object hosts: ${SCRIPTS_HELP}`] : []),
    'Call discover() for available namespaces and scripts. Use discover({ namespace }) for full signatures when needed.',
  ].join('\n');
  // Remote MCP publishes a stable declaration; discovery there remains live.
  const promptNamespaces = () => {
    if (!allowBackground) return [];
    const service = discovery ? discovery(false) : isolate();
    if (!service) return [];
    return visible(service).sort((a, b) => (a.promptPriority ?? Infinity) - (b.promptPriority ?? Infinity));
  };
  const guidance = () =>
    promptNamespaces().flatMap((namespace) => {
      const { name, promptGuideline, memberGuidance } = namespace;
      const owner = registry.sourceOf?.(namespace) ?? name;
      return [
        ...(promptGuideline ? [{ source: owner, name, text: promptGuideline }] : []),
        ...(memberGuidance ?? []).map(({ source, member, text }) => ({ source, name: `${name}.${member}`, text })),
      ];
    });
  const exec: CodemodeTools['exec'] = {
    name: 'exec',
    label: 'Exec',
    providerDescription: execDescription,
    get description() {
      const ordered = promptNamespaces();
      let description = execDescription;
      for (const [index, namespace] of ordered.entries()) {
        const sentence = /^.*?[.!?](?=\s|$)/su.exec(namespace.summary)?.[0] ?? namespace.summary;
        const summary =
          sentence.length > MAX_CATALOG_SUMMARY ? `${sentence.slice(0, MAX_CATALOG_SUMMARY - 1)}…` : sentence;
        const line = `\n- ${namespace.name}: ${summary}`;
        if (description.length + line.length + CATALOG_OVERFLOW_RESERVE > MAX_EXEC_DESCRIPTION)
          return `${description}\nand ${ordered.length - index} more; discover() lists all`;
        description += line;
      }
      return description;
    },
    parameters: ExecToolSchema,
    get promptSnippet() {
      if (!allowBackground) return 'Run JavaScript in a foreground sandbox';
      const names = promptNamespaces()
        .filter(({ promptPriority }) => promptPriority !== undefined)
        .map(({ name }) => name);
      return `Run TypeScript${names.length ? ` with ${names.join(', ')}` : ''}. Use discover for signatures.`;
    },
    get promptGuidelines() {
      return [...new Set(guidance().map(({ text }) => text))];
    },
    get promptGuidelineContributions() {
      return guidance();
    },
    executionMode: 'serial',
    async execute(toolCallId, parameters: ExecToolParams, signal, onUpdate, execution) {
      if ((execution.restrictedTools || isForkReadonly(execution)) && execution.caller !== 'child')
        return refused('Restricted code mode requires a child caller.');
      if (isForkReadonly(execution) && !execution.restrictedTools)
        return refused('Fork read-only code mode requires restrictedTools.');
      return launchScriptRaw(toolCallId, parameters, signal, onUpdate, execution, EXEC_LAUNCH);
    },
  };
  const runScript: CodemodeTools['runScript'] = {
    name: 'run_script',
    label: 'Run script',
    description: [
      'Run a saved TypeScript script file the same way exec runs inline code.',
      'Use it after an exec run fails: edit the saved file it names with files.edit, then pass that path here instead of resending the code.',
      'path takes the absolute .ts path or a specifier such as session:exec-3, <domain>/<name> or ./name.',
      'args, when given, is bound as the global `args`. timeoutMs and background work as in exec.',
    ].join('\n'),
    parameters: RunScriptToolSchema,
    promptSnippet: 'Rerun a saved exec script file after editing it.',
    executionMode: 'serial',
    async execute(toolCallId, parameters: RunScriptToolParams, signal, onUpdate, execution) {
      if (execution.restrictedTools || isForkReadonly(execution))
        return refused('run_script is unavailable in restricted code mode.', 'validation');
      if (!allowBackground) return refused('run_script is not available in remote code mode.', 'validation');
      if (!scripts || !fs?.()) return refused('Saved scripts are not available on this host.', 'validation');
      let resolved: { readonly id: string; readonly source: string };
      try {
        resolved = await scripts.resolve(parameters.path, activeDomains(execution), {
          remote: execution.mcpSkills !== undefined,
        });
      } catch (error) {
        return refused(`${error instanceof Error ? error.message : String(error)} Nothing ran.`, 'validation');
      }
      if (!resolved.id.endsWith('.ts'))
        return refused('run_script only executes .ts script files. Nothing ran.', 'validation');
      const preparedScript = { specifier: scripts.specifierFor?.(resolved.id) ?? resolved.id, path: resolved.id };
      return launchScriptRaw(
        toolCallId,
        {
          code: resolved.source,
          args: parameters.args,
          ...(parameters.timeoutMs === undefined ? {} : { timeoutMs: parameters.timeoutMs }),
          ...(parameters.background === undefined ? {} : { background: parameters.background }),
        },
        signal,
        onUpdate,
        execution,
        { toolName: 'run_script', preparedScript },
      );
    },
  };
  /** One cancel for the agent's `exec_cancel` and the page's stop control; only the owning session may stop a job. */
  const cancel = (sessionId: string, id: string, reason?: string): 'stopping' | 'finished' | 'foreign' => {
    const job = jobs.get(id);
    if (job && job.sessionId !== sessionId) return 'foreign';
    if (job?.status !== 'running') return 'finished';
    job.stopping = true;
    if (job.live) job.live.revision += 1;
    job.controller.abort(reason ? new Error(reason) : undefined);
    job.interrupt();
    onBackgroundProgress?.();
    return 'stopping';
  };

  const execCancel: CodemodeTools['execCancel'] = {
    name: 'exec_cancel',
    effect: 'session',
    label: 'Cancel Exec',
    description: 'Cancel a background exec in this session. Its terminal message follows child cleanup.',
    parameters: ExecCancelToolSchema,
    mainAgentOnly: true,
    executionMode: 'serial',
    async execute(_toolCallId, parameters: ExecCancelToolParams, _signal, _onUpdate, execution) {
      const status = cancel(execution.sessionId, parameters.id, parameters.reason);
      if (status === 'foreign') return text('Background exec belongs to another session.', true);
      return text(JSON.stringify({ id: parameters.id, status }));
    },
  };

  const stopCommand: CodemodeTools['stopCommand'] = {
    name: CODEMODE_STOP_COMMAND,
    description: 'Stop one background code-mode script in this session by its id.',
    async execute(args, context) {
      const id = args.trim();
      if (!id)
        throw new Error(
          t('codemode.command.stopUsage', 'Usage: {command} <script-id>', { command: `/${CODEMODE_STOP_COMMAND}` }),
        );
      const status = cancel(context.sessionId, id, 'Stopped by the person.');
      await context.client.notify(
        status === 'stopping'
          ? {
              body: t('codemode.notice.stopping', 'Stopping the background script; it reports its own end.'),
              level: 'info',
              localization: {
                body: {
                  key: 'codemode.notice.stopping',
                  fallback: 'Stopping the background script; it reports its own end.',
                },
              },
            }
          : {
              body: t('codemode.notice.notRunning', 'No running background script {id} in this session.', { id }),
              level: 'warning',
              localization: {
                body: {
                  key: 'codemode.notice.notRunning',
                  fallback: 'No running background script {id} in this session.',
                  vars: { id },
                },
              },
            },
      );
    },
  };

  const backgroundScripts: CodemodeTools['backgroundScripts'] = (sessionId) =>
    [...jobs.values()]
      .filter((job) => job.sessionId === sessionId)
      .map((job) => ({
        id: job.id,
        label: job.label,
        startedAt: job.startedAt,
        status: job.status,
        ...(job.stopping ? { stopping: true as const } : {}),
        callsCount: job.live?.totalCalls ?? 0,
        ...(job.live?.lastCallName === undefined ? {} : { lastCall: job.live.lastCallName }),
        inspectable: job.status === 'running' ? job.inspectable : inspectorSnapshots.has(job.id),
      }));

  const recentBackgroundScripts: CodemodeTools['recentBackgroundScripts'] = (sessionId, now = Date.now()) =>
    closing || ownerSignal.aborted
      ? []
      : [...inspectorSnapshots.values()]
          .filter(
            (snapshot) =>
              snapshot.sessionId === sessionId &&
              snapshot.phase === 'terminal' &&
              snapshot.expiresAt !== undefined &&
              Date.parse(snapshot.expiresAt) > now,
          )
          .sort((left, right) => (Date.parse(right.endedAt) || 0) - (Date.parse(left.endedAt) || 0))
          .map((snapshot) => ({
            id: snapshot.id,
            label: snapshot.label,
            startedAt: snapshot.startedAt,
            endedAt: snapshot.endedAt,
            expiresAt: snapshot.expiresAt!,
            outcome: snapshot.outcome,
            callsCount: snapshot.totalCalls,
            ...(snapshot.lastCallName === undefined ? {} : { lastCall: snapshot.lastCallName }),
            inspectable: true,
          }));

  const readScriptDetail: CodemodeTools['readScriptDetail'] = (sessionId, scriptId, sinceRev) => {
    if (closing || ownerSignal.aborted) return undefined;
    const job = jobs.get(scriptId);
    if (job !== undefined) {
      if (job.sessionId !== sessionId) return undefined;
      if (job.status === 'running') {
        const live = job.live;
        if (!live) return undefined;
        const summary: BackgroundScriptSummaryView = {
          id: job.id,
          label: job.label,
          startedAt: job.startedAt,
          status: 'running',
          ...(job.stopping ? { stopping: true as const } : {}),
          callsCount: live.totalCalls,
          ...(live.lastCallName === undefined ? {} : { lastCall: live.lastCallName }),
          inspectable: true,
        };
        if (sinceRev !== undefined && sinceRev === live.revision) {
          return { unchanged: true, rev: live.revision, script: summary };
        }
        return projectScriptDetail({
          rev: live.revision,
          phase: 'live',
          script: summary,
          code: live.code,
          consoleLines: live.outputLines,
          calls: live.calls,
          totalCalls: live.totalCalls,
          topLevelImageCount: live.outputImagesCount(),
          approvals: live.approvals.map((entry) => ({
            approvalId: entry.approvalId,
            name: entry.name,
            ...(entry.repeat ? { repeat: true } : {}),
            ...(entry.reason === undefined ? {} : { reason: entry.reason }),
          })),
          rejections: live.rejections.map((entry) => ({
            operation: entry.operation,
            ...(entry.code === undefined ? {} : { code: entry.code }),
            ran: entry.ran,
          })),
        });
      }
      // Reporting job: read from inspectorSnapshots if not evicted.
      const snapshot = inspectorSnapshots.get(scriptId);
      if (!snapshot || snapshot.sessionId !== sessionId) return undefined;
      const summary: BackgroundScriptSummaryView = {
        id: snapshot.id,
        label: snapshot.label,
        startedAt: snapshot.startedAt,
        status: 'reporting',
        endedAt: snapshot.endedAt,
        outcome: snapshot.outcome,
        callsCount: snapshot.totalCalls,
        ...(snapshot.lastCallName === undefined ? {} : { lastCall: snapshot.lastCallName }),
        inspectable: true,
      };
      if (sinceRev !== undefined && sinceRev === snapshot.rev) {
        return { unchanged: true, rev: snapshot.rev, script: summary };
      }
      return projectScriptDetail({
        rev: snapshot.rev,
        phase: 'terminal',
        script: summary,
        code: snapshot.code,
        outputText: snapshot.outputText,
        calls: snapshot.calls,
        totalCalls: snapshot.totalCalls,
        topLevelImageCount: snapshot.topLevelImageCount,
        ...(snapshot.logPath === undefined ? {} : { logPath: snapshot.logPath }),
        ...(snapshot.approvals === undefined ? {} : { approvals: snapshot.approvals }),
        ...(snapshot.rejections === undefined ? {} : { rejections: snapshot.rejections }),
        ...(snapshot.failure === undefined ? {} : { failure: snapshot.failure }),
      });
    }

    const snapshot = inspectorSnapshots.get(scriptId);
    if (
      !snapshot ||
      snapshot.sessionId !== sessionId ||
      snapshot.phase !== 'terminal' ||
      snapshot.expiresAt === undefined ||
      Date.parse(snapshot.expiresAt) <= Date.now()
    ) {
      return undefined;
    }
    const summary: BackgroundScriptSummaryView = {
      id: snapshot.id,
      label: snapshot.label,
      startedAt: snapshot.startedAt,
      status: 'terminal',
      endedAt: snapshot.endedAt,
      expiresAt: snapshot.expiresAt,
      outcome: snapshot.outcome,
      callsCount: snapshot.totalCalls,
      ...(snapshot.lastCallName === undefined ? {} : { lastCall: snapshot.lastCallName }),
      inspectable: true,
    };
    if (sinceRev !== undefined && sinceRev === snapshot.rev) {
      return { unchanged: true, rev: snapshot.rev, script: summary };
    }
    return projectScriptDetail({
      rev: snapshot.rev,
      phase: 'terminal',
      script: summary,
      code: snapshot.code,
      outputText: snapshot.outputText,
      calls: snapshot.calls,
      totalCalls: snapshot.totalCalls,
      topLevelImageCount: snapshot.topLevelImageCount,
      ...(snapshot.logPath === undefined ? {} : { logPath: snapshot.logPath }),
      ...(snapshot.approvals === undefined ? {} : { approvals: snapshot.approvals }),
      ...(snapshot.rejections === undefined ? {} : { rejections: snapshot.rejections }),
      ...(snapshot.failure === undefined ? {} : { failure: snapshot.failure }),
    });
  };

  const runApproved: CodemodeTools['runApproved'] = async (call, signal, sessionId) => {
    const name = call.operation.name;
    const [namespaceName, ...path] = name.split('.');
    const namespace = registry.list().find((entry) => entry.name === namespaceName);
    const expectedBinding = call.environmentBinding ?? approvalBindings.get(call.approvalId);
    const assertEnvironmentBinding = async (): Promise<void> => {
      if (!environmentBinding && expectedBinding === undefined) return;
      let actual: PoShellEnvironmentBinding | undefined;
      try {
        actual = await captureEnvironmentBinding();
      } catch {
        throw environmentChangedError();
      }
      if (expectedBinding === undefined) {
        // Missing binding entry: fail closed whenever an active environment binding exists.
        if (actual !== undefined) throw environmentChangedError();
        return;
      }
      if (actual === undefined || !sameEnvironmentBinding(expectedBinding, actual)) throw environmentChangedError();
    };
    return invokeMember(namespace, name, async () => {
      try {
        if (namespace === undefined || namespace.eligible?.() === false || path.length === 0)
          throw inactiveMember(name);
        // Only a member that still declares approval is replayed, so a changed namespace cannot widen what runs.
        const policy = namespace.approval?.[path.join('.')];
        if (policy === undefined)
          throw Object.assign(
            new Error(`'${name}' no longer asks for approval, so it was not replayed. Nothing ran.`),
            {
              code: 'gate/invalid_policy',
              ran: false,
            },
          );
        if (signal.aborted)
          throw Object.assign(new Error(`'${name}' was cancelled. Nothing ran.`, { cause: signal.reason }), {
            code: 'gate/cancelled',
            ran: false,
          });
        // A member that declares itself environment independent checks its own preconditions on replay.
        if (policy.environmentIndependent !== true) await assertEnvironmentBinding();
        const args = call.argumentFormat === 'positional' ? call.input : [call.input];
        if (!Array.isArray(args))
          throw new ExecInvalidInput({ message: `'${name}' has an invalid saved argument list. Nothing ran.` });
        const cleanups: (() => void | Promise<void>)[] = [];
        const generation = registry.generationOf?.(namespace);
        const callId = `approval:${call.approvalId}`;
        const approvedCall = {
          approvalId: call.approvalId,
          ...(call.pinnedSnapshots ? { pinnedSnapshots: call.pinnedSnapshots } : {}),
          strictArgs: policy.resolve !== undefined,
        };
        let sequence = 0;
        const operation: NonNullable<PoCodemodeRun['operation']> = async (
          { name, redactFeedback = (text) => text, ...call },
          perform,
        ) => {
          signal.throwIfAborted();
          if (runOperation === undefined) return { value: await perform(call.args), notes: [] };
          const id = `${callId}:${++sequence}`;
          const outcome = await runOperation(
            {
              ...withoutAccess(call),
              ...hostAccess(resolveMemberAccess(namespace, memberPathOf(namespace, name), call.args)),
              operation: { kind: 'codemode', name },
              callId: id,
              caller: 'main',
              interaction: 'interactive',
              approvedCall,
              ...(expectedBinding ? { environmentBinding: copyEnvironmentBinding(expectedBinding) } : {}),
            },
            perform,
            signal,
          );
          const notes = outcome.notes.map(redactFeedback);
          if (outcome.status === 'pending')
            throw new ApprovalPendingError({ approvalId: outcome.approvalId, message: redactFeedback(outcome.reason) });
          if (outcome.status === 'blocked') {
            const { reason, code } = outcome;
            throw Object.assign(
              new Error(
                rejectedMessage({
                  operation: name,
                  callId: id,
                  reason: redactFeedback(reason),
                  notes,
                  ran: false,
                  ...(code === undefined ? {} : { code }),
                }),
              ),
              { code, ran: false },
            );
          }
          if (outcome.failure !== undefined) {
            const { failure, failureCode } = outcome;
            throw Object.assign(
              new Error(
                rejectedMessage({
                  operation: name,
                  callId: id,
                  reason: redactFeedback(failure),
                  notes,
                  ran: true,
                  ...(failureCode === undefined ? {} : { code: failureCode }),
                }),
              ),
              { code: failureCode, ran: true },
            );
          }
          return { value: outcome.value, notes };
        };
        const bound = namespace.bind({
          source: '',
          sessionId,
          ...(expectedBinding ? { environmentBinding: copyEnvironmentBinding(expectedBinding) } : {}),
          caller: 'main',
          toolCallId: callId,
          interaction: 'interactive',
          signal,
          onDispose: (cleanup) => void cleanups.push(cleanup),
          record: () => undefined,
          emitImage: () => ({ emitted: false, warning: 'An approved call cannot show images.' }),
          approvedCall,
          operation,
        });
        try {
          let receiver: unknown = bound;
          let member: unknown = bound;
          for (const key of path) {
            receiver = member;
            member = typeof member === 'object' && member !== null ? Reflect.get(member, key, member) : undefined;
          }
          if (typeof member !== 'function') throw inactiveMember(name);
          const perform = async (input: readonly unknown[]) => {
            signal.throwIfAborted();
            if (
              !registry.list().includes(namespace) ||
              namespace.eligible?.() === false ||
              registry.isActive?.(namespace, path.join('.'), generation) === false
            )
              throw inactiveMember(name);
            if (policy.environmentIndependent !== true) await assertEnvironmentBinding();
            return Reflect.apply(member, receiver, input);
          };
          if (namespace.selfDispatch) return await perform(args);
          return (await operation({ name, args }, perform)).value;
        } finally {
          for (const cleanup of cleanups.reverse()) await cleanup();
        }
      } finally {
        approvalBindings.delete(call.approvalId);
      }
    });
  };

  return {
    discover,
    exec,
    execCancel,
    runScript,
    backgroundWork,
    stopCommand,
    backgroundScripts,
    recentBackgroundScripts,
    readScriptDetail,
    runApproved,
    async dispose() {
      closing = true;
      for (const job of jobs.values())
        if (job.status === 'running')
          recordCodemodeEvent('po_codemode.background_job', { status: 'interrupted', job_id: job.id });
      inspectorSnapshots.clear();
      if (!sharedApprovalBindings) approvalBindings.clear();
      lifecycle.abort();
      const results = await Promise.allSettled([...activeRuns, ...[...jobs.values()].map((job) => job.done)]);
      inspectorSnapshots.clear();
      await Promise.all(timers);
      const errors = [
        ...shutdownErrors.splice(0),
        ...results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : [])),
      ];
      if (errors.length > 0)
        throw new AggregateError(errors, `Code mode shutdown failed: ${errors.map(String).join('; ')}`);
    },
  };
}
