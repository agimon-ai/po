import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

import {
  PO_HEADLESS_HOOK_STAGES,
  type PoHeadlessEventName,
  type PoHeadlessHook,
  type PoHeadlessHookStage,
} from '../../../src/exports/headless';
import { planHooks } from '../../../src/systems/main/adapters/headlessHookOrder';
import type { Owned } from '../../../src/systems/main/adapters/headlessHostSupport';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../../../../..');

const STAGE_RANK = new Map<PoHeadlessHookStage, number>(PO_HEADLESS_HOOK_STAGES.map((stage, index) => [stage, index]));

const KNOWN_EVENTS = new Set<string>([
  'session_start',
  'session_ready',
  'session_compact',
  'session_before_compact',
  'session_tree',
  'session_shutdown',
  'before_agent_start',
  'context',
  'before_provider_request',
  'provider_request_observed',
  'model_select',
  'person_input',
  'agent_start',
  'agent_end',
  'agent_settled',
  'turn_start',
  'turn_end',
  'message_start',
  'message_update',
  'message_end',
  'tool_call',
  'tool_execution_start',
  'tool_execution_update',
  'tool_execution_end',
  'tool_result',
  'operation_before',
  'operation_after',
]);

/** Known files outside routed hook/*.server.ts that declare imperative production hooks. */
const IMPERATIVE_HOOK_FILES = [
  'layers/agent/po-user-feedback/src/extensions/workspaces/sessions/(backend)/root.server.ts',
  'layers/dev/po-lint/src/services/sessionReview/index.ts',
  'layers/dev/po-style-system/src/services/storyReview/session.ts',
  'packages/foundations/po-author/src/services/authorFeedbackLedger/index.ts',
  'packages/foundations/po-author/src/services/authorGuides/index.ts',
  'packages/foundations/po-codemode/src/extensions/workspaces/sessions/(backend)/_lib/codemodeSession.ts',
  'packages/foundations/po-infinite-canvas/src/services/canvasSettleHook/index.ts',
  'packages/foundations/po-network/src/services/objectiveSteering/index.ts',
  'packages/foundations/po-network/src/services/sessionSurface/index.ts',
  'packages/foundations/po-review/src/extensions/workspaces/sessions/(backend)/_lib/reviewRuntime.ts',
  'packages/foundations/po-wake/src/services/wakeSession/index.ts',
];

/** Dormant hooks intentionally not active at runtime. */
const DORMANT_HOOK_NAMES = new Set(['workflow-delegate-optional-settle']);

/** Non-hook object literals inside imperative files that happen to have event/name/handle keys. */
const EXCLUDED_HOOK_NAMES = new Set(['codemode-how-to-wake']);

type DiscoveredHook = {
  pkg: string;
  file: string;
  event: PoHeadlessEventName;
  name: string;
  stage?: PoHeadlessHookStage;
  before?: readonly string[];
  after?: readonly string[];
  concurrent?: boolean;
  bestEffort?: boolean;
  failure?: string;
};

type PresetFile = {
  default?: { packages?: readonly (string | { name: string })[] };
  layers?: Record<string, { packages?: readonly (string | { name: string })[] }>;
  preset?: Record<string, { layers?: readonly string[] }>;
};

function findPackageName(filePath: string): string {
  let dir = path.dirname(filePath);
  while (dir.startsWith(REPO_ROOT)) {
    const pkgJson = path.join(dir, 'package.json');
    if (fs.existsSync(pkgJson)) {
      const parsed = JSON.parse(fs.readFileSync(pkgJson, 'utf8')) as { name?: string };
      if (parsed.name) return parsed.name;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.relative(REPO_ROOT, filePath);
}

function collectRoutedHookFiles(rootDir: string, out: string[] = []): string[] {
  if (!fs.existsSync(rootDir)) return out;
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'tests' || entry.name === '_lib') {
      continue;
    }
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      collectRoutedHookFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.server.ts') && path.basename(path.dirname(full)) === 'hook') {
      out.push(full);
    }
  }
  return out;
}

/** Skip strings, template literals, and comments; return matching brace index or -1. */
function findMatchingBrace(source: string, openIndex: number): number {
  let depth = 0;
  let i = openIndex;
  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      i++;
      while (i < source.length) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

/** Extract top-level properties from an object literal body (ignoring nested objects/arrays). */
function readTopLevelProps(body: string): Map<string, string> {
  const props = new Map<string, string>();
  let braceDepth = 0;
  let bracketDepth = 0;
  let parenDepth = 0;
  let i = 0;
  const readKey = (): string | undefined => {
    while (i < body.length && /\s/.test(body[i]!)) i++;
    if (body[i] === '/' && body[i + 1] === '/') {
      while (i < body.length && body[i] !== '\n') i++;
      return readKey();
    }
    if (body[i] === '/' && body[i + 1] === '*') {
      i += 2;
      while (i < body.length && !(body[i] === '*' && body[i + 1] === '/')) i++;
      i += 2;
      return readKey();
    }
    if (body[i] === "'" || body[i] === '"') {
      const quote = body[i]!;
      const start = ++i;
      while (i < body.length && body[i] !== quote) {
        if (body[i] === '\\') i++;
        i++;
      }
      return body.slice(start, i++);
    }
    const match = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(body.slice(i));
    if (match) {
      i += match[0].length;
      return match[0];
    }
    return undefined;
  };

  while (i < body.length) {
    while (i < body.length && /\s|,/.test(body[i]!)) i++;
    if (i >= body.length) break;
    if (body[i] === '/' && body[i + 1] === '/') {
      while (i < body.length && body[i] !== '\n') i++;
      continue;
    }
    if (body[i] === '/' && body[i + 1] === '*') {
      i += 2;
      while (i < body.length && !(body[i] === '*' && body[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (body[i] === '.' && body[i + 1] === '.' && body[i + 2] === '.') {
      i += 3;
      while (i < body.length) {
        const ch = body[i]!;
        if (ch === "'" || ch === '"' || ch === '`') {
          const q = ch;
          i++;
          while (i < body.length) {
            if (body[i] === '\\') {
              i += 2;
              continue;
            }
            if (body[i] === q) {
              i++;
              break;
            }
            i++;
          }
          continue;
        }
        if (ch === '{') braceDepth++;
        else if (ch === '}') braceDepth--;
        else if (ch === '[') bracketDepth++;
        else if (ch === ']') bracketDepth--;
        else if (ch === '(') parenDepth++;
        else if (ch === ')') parenDepth--;
        else if (ch === ',' && braceDepth === 0 && bracketDepth === 0 && parenDepth === 0) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    const key = readKey();
    if (!key) {
      i++;
      continue;
    }
    while (i < body.length && /\s/.test(body[i]!)) i++;
    if (body[i] !== ':') {
      // Method shorthand or spread/shorthand property: skip until top-level comma.
      while (i < body.length) {
        const ch = body[i]!;
        if (ch === "'" || ch === '"' || ch === '`') {
          const q = ch;
          i++;
          while (i < body.length) {
            if (body[i] === '\\') {
              i += 2;
              continue;
            }
            if (body[i] === q) {
              i++;
              break;
            }
            i++;
          }
          continue;
        }
        if (ch === '{') braceDepth++;
        else if (ch === '}') braceDepth--;
        else if (ch === '[') bracketDepth++;
        else if (ch === ']') bracketDepth--;
        else if (ch === '(') parenDepth++;
        else if (ch === ')') parenDepth--;
        else if (ch === ',' && braceDepth === 0 && bracketDepth === 0 && parenDepth === 0) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    i++; // consume ':'
    while (i < body.length && /\s/.test(body[i]!)) i++;
    const valStart = i;
    while (i < body.length) {
      const ch = body[i]!;
      const next = body[i + 1];
      if (ch === '/' && next === '/') {
        while (i < body.length && body[i] !== '\n') i++;
        continue;
      }
      if (ch === '/' && next === '*') {
        i += 2;
        while (i < body.length && !(body[i] === '*' && body[i + 1] === '/')) i++;
        i += 2;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') {
        const q = ch;
        i++;
        while (i < body.length) {
          if (body[i] === '\\') {
            i += 2;
            continue;
          }
          if (body[i] === q) {
            i++;
            break;
          }
          i++;
        }
        continue;
      }
      if (ch === '{') braceDepth++;
      else if (ch === '}') braceDepth--;
      else if (ch === '[') bracketDepth++;
      else if (ch === ']') bracketDepth--;
      else if (ch === '(') parenDepth++;
      else if (ch === ')') parenDepth--;
      else if (ch === ',' && braceDepth === 0 && bracketDepth === 0 && parenDepth === 0) {
        break;
      }
      i++;
    }
    props.set(key, body.slice(valStart, i).trim());
    if (body[i] === ',') i++;
  }
  return props;
}

function unquote(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.replace(/\s+as\s+const$/, '').trim();
  const match = /^(['"])([^'"]+)\1$/.exec(trimmed);
  return match?.[2];
}

function parseStringArray(value: string | undefined): readonly string[] | undefined {
  if (!value) return undefined;
  const trimmed = value.replace(/\s+as\s+const$/, '').trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return undefined;
  const matches = [...trimmed.matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1]!);
  return matches;
}

function inferEventFromRoutedPath(filePath: string): string | undefined {
  if (path.basename(path.dirname(filePath)) !== 'hook') return undefined;
  const stem = path.basename(filePath, '.server.ts');
  const normalized = stem
    .replaceAll('-', '_')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase();
  return KNOWN_EVENTS.has(normalized) ? normalized : undefined;
}

function extractHooksFromFile(filePath: string): DiscoveredHook[] {
  const source = fs.readFileSync(filePath, 'utf8');
  const pkg = findPackageName(filePath);
  const relFile = path.relative(REPO_ROOT, filePath);
  const routedEvent = inferEventFromRoutedPath(filePath);
  const hooks: DiscoveredHook[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const q = ch;
      i++;
      while (i < source.length) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === q) {
          break;
        }
        i++;
      }
      continue;
    }
    if (ch !== '{') continue;
    const close = findMatchingBrace(source, i);
    if (close === -1) continue;
    const props = readTopLevelProps(source.slice(i + 1, close));
    const event = unquote(props.get('event')) ?? routedEvent;
    const name = unquote(props.get('name'));
    if (!event || !name || !KNOWN_EVENTS.has(event) || EXCLUDED_HOOK_NAMES.has(name)) continue;
    if (!props.has('handle') && !props.has('description')) continue;
    const key = `${event}:${name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const stageRaw = unquote(props.get('stage'));
    hooks.push({
      pkg,
      file: relFile,
      event: event as PoHeadlessEventName,
      name,
      ...(stageRaw ? { stage: stageRaw as PoHeadlessHookStage } : {}),
      ...(props.has('before') ? { before: parseStringArray(props.get('before')) } : {}),
      ...(props.has('after') ? { after: parseStringArray(props.get('after')) } : {}),
      ...(props.get('concurrent') === 'true' ? { concurrent: true } : {}),
      ...(props.get('bestEffort') === 'true' ? { bestEffort: true } : {}),
      ...(unquote(props.get('failure')) ? { failure: unquote(props.get('failure')) } : {}),
    });
  }
  return hooks;
}

function loadProductionHooks(): DiscoveredHook[] {
  const routed = [
    ...collectRoutedHookFiles(path.join(REPO_ROOT, 'packages')),
    ...collectRoutedHookFiles(path.join(REPO_ROOT, 'layers')),
  ].sort();
  const imperative = IMPERATIVE_HOOK_FILES.map((rel) => path.join(REPO_ROOT, rel)).filter((f) => fs.existsSync(f));
  const files = [...new Set([...routed, ...imperative])].sort();
  return files.flatMap(extractHooksFromFile);
}

function toOwnedHook(hook: DiscoveredHook): Owned<PoHeadlessHook> {
  return {
    source: hook.pkg,
    value: {
      event: hook.event,
      name: hook.name,
      ...(hook.stage ? { stage: hook.stage } : {}),
      ...(hook.before ? { before: hook.before } : {}),
      ...(hook.after ? { after: hook.after } : {}),
      ...(hook.concurrent ? { concurrent: true } : {}),
      ...(hook.bestEffort ? { bestEffort: true } : {}),
      ...(hook.failure ? { failure: hook.failure as 'block' } : {}),
      handle: () => undefined,
    } as PoHeadlessHook,
  };
}

function packageNameOf(entry: string | { name: string }): string {
  return typeof entry === 'string' ? entry : entry.name;
}

function loadPresets(): PresetFile {
  const presetPath = path.join(REPO_ROOT, '.po/staging/presets.yaml');
  return parseYaml(fs.readFileSync(presetPath, 'utf8')) as PresetFile;
}

function buildPresetPackageOrder(
  presets: PresetFile,
  presetName: string,
  options?: {
    reverseDefault?: boolean;
    reverseLayers?: boolean;
    reverseLayerPackages?: boolean;
  },
): string[] {
  const defaultPkgs = (presets.default?.packages ?? []).map(packageNameOf);
  if (options?.reverseDefault) defaultPkgs.reverse();
  const layerNames = [...(presets.preset?.[presetName]?.layers ?? [])];
  if (options?.reverseLayers) layerNames.reverse();
  const ordered: string[] = [...defaultPkgs];
  for (const layerName of layerNames) {
    const layerPkgs = (presets.layers?.[layerName]?.packages ?? []).map(packageNameOf);
    if (options?.reverseLayerPackages) layerPkgs.reverse();
    ordered.push(...layerPkgs);
  }
  return [...new Set(ordered)];
}

/** Deterministic Mulberry32 PRNG for reproducible shuffle permutations. */
function seededShuffle<T>(items: readonly T[], seed: number): T[] {
  const out = [...items];
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

function allSubsets<T>(items: readonly T[]): T[][] {
  const result: T[][] = [];
  const total = 1 << items.length;
  for (let mask = 0; mask < total; mask++) {
    const subset: T[] = [];
    for (let bit = 0; bit < items.length; bit++) {
      if ((mask & (1 << bit)) !== 0) subset.push(items[bit]!);
    }
    result.push(subset);
  }
  return result;
}

function orderByPackages(hooks: readonly DiscoveredHook[], packageOrder: readonly string[]): DiscoveredHook[] {
  const rank = new Map<string, number>();
  packageOrder.forEach((pkg, idx) => rank.set(pkg, idx));
  return [...hooks].sort((a, b) => (rank.get(a.pkg) ?? -1) - (rank.get(b.pkg) ?? -1));
}

function indexMapFor(ordered: readonly Owned<PoHeadlessHook>[], event: PoHeadlessEventName): Map<string, number> {
  const positions = new Map<string, number>();
  let idx = 0;
  for (const entry of ordered) {
    if (entry.value.event !== event || !entry.value.name) continue;
    positions.set(entry.value.name, idx++);
  }
  return positions;
}

function assertBeforeIfBoth(
  positions: Map<string, number>,
  event: string,
  earlier: string,
  later: string,
  label: string,
): void {
  const a = positions.get(earlier);
  const b = positions.get(later);
  if (a === undefined || b === undefined) return;
  expect(a, `[${label}] ${event}: expected ${earlier} (${a}) before ${later} (${b})`).toBeLessThan(b);
}

/** Assert every mandatory ordering invariant from the approved plan for all hooks present. */
function assertMandatoryOrderingInvariants(ordered: readonly Owned<PoHeadlessHook>[], label: string): void {
  // session_start: prepare -> normal -> settle
  {
    const pos = indexMapFor(ordered, 'session_start');
    const prepare = ['mode-restore-session-selection', 'profile-initialize-session-identity'];
    const normal = ['trace-session-start', 'restore-plan-session', 'restore-session-goal', 'review-code-lint-notice'];
    const settle = ['cache-initialize-session'];
    for (const p of prepare) for (const n of normal) assertBeforeIfBoth(pos, 'session_start', p, n, label);
    for (const p of prepare) for (const s of settle) assertBeforeIfBoth(pos, 'session_start', p, s, label);
    for (const n of normal) for (const s of settle) assertBeforeIfBoth(pos, 'session_start', n, s, label);
  }

  // session_ready: prepare -> normal -> settle
  {
    const pos = indexMapFor(ordered, 'session_ready');
    const prepare = ['restore-autocompact-checkpoint', 'codemode-guidance'];
    const normal = ['team-restore-subagent-runs', 'session-reattach-child-report-sink'];
    const settle = ['check-restored-goal'];
    for (const p of prepare) for (const n of normal) assertBeforeIfBoth(pos, 'session_ready', p, n, label);
    for (const p of prepare) for (const s of settle) assertBeforeIfBoth(pos, 'session_ready', p, s, label);
    for (const n of normal) for (const s of settle) assertBeforeIfBoth(pos, 'session_ready', n, s, label);
  }

  // before_agent_start: guard -> prepare -> normal; group cue -> org chart cue
  {
    const pos = indexMapFor(ordered, 'before_agent_start');
    for (const [name] of pos) {
      if (name !== 'profile-verify-run-readiness') {
        assertBeforeIfBoth(pos, 'before_agent_start', 'profile-verify-run-readiness', name, label);
      }
      if (name !== 'profile-verify-run-readiness' && name !== 'author-freeze-guides-before-prompt') {
        assertBeforeIfBoth(pos, 'before_agent_start', 'author-freeze-guides-before-prompt', name, label);
      }
    }
    assertBeforeIfBoth(pos, 'before_agent_start', 'session-group-discovery-cue', 'org-chart-metadata-cue', label);
  }

  // context: autocompact -> plan
  {
    const pos = indexMapFor(ordered, 'context');
    assertBeforeIfBoth(pos, 'context', 'project-autocompact-context', 'project-plan-state-context', label);
  }

  // before_provider_request: cache rewrite -> trace
  {
    const pos = indexMapFor(ordered, 'before_provider_request');
    assertBeforeIfBoth(pos, 'before_provider_request', 'cache-rewrite-provider-key', 'trace-provider-request', label);
  }

  // operation_before: plan guard -> lint check
  {
    const pos = indexMapFor(ordered, 'operation_before');
    assertBeforeIfBoth(pos, 'operation_before', 'guard-plan-codemode-operations', 'lint-check-extension-build', label);
  }

  // operation_after: edit presence -> lint track
  {
    const pos = indexMapFor(ordered, 'operation_after');
    assertBeforeIfBoth(pos, 'operation_after', 'observe-edit-presence', 'lint-track-file-operations', label);
  }

  // session_before_compact: goal pause -> autocompact coordinate
  {
    const pos = indexMapFor(ordered, 'session_before_compact');
    assertBeforeIfBoth(
      pos,
      'session_before_compact',
      'pause-goal-compaction-checks',
      'coordinate-autocompact-request',
      label,
    );
  }

  // session_compact: prepare -> runner -> task -> team -> goal resume
  {
    const pos = indexMapFor(ordered, 'session_compact');
    const prepare = ['reconcile-native-compaction', 'session-expire-mention-grants'];
    const normal = [
      'restore-runner-compaction-context',
      'task-reset-reminders-after-compaction',
      'team-reset-roster-after-compaction',
    ];
    const settle = ['resume-goal-compaction-checks'];
    for (const p of prepare) for (const n of normal) assertBeforeIfBoth(pos, 'session_compact', p, n, label);
    for (const p of prepare) for (const s of settle) assertBeforeIfBoth(pos, 'session_compact', p, s, label);
    for (const n of normal) for (const s of settle) assertBeforeIfBoth(pos, 'session_compact', n, s, label);
    assertBeforeIfBoth(
      pos,
      'session_compact',
      'restore-runner-compaction-context',
      'task-reset-reminders-after-compaction',
      label,
    );
    assertBeforeIfBoth(
      pos,
      'session_compact',
      'restore-runner-compaction-context',
      'team-reset-roster-after-compaction',
      label,
    );
    assertBeforeIfBoth(
      pos,
      'session_compact',
      'task-reset-reminders-after-compaction',
      'team-reset-roster-after-compaction',
      label,
    );
  }

  // session_tree: goal fence (guard) -> autocompact (prepare) -> normal (task -> team) -> goal restore (settle) -> autostop (finalize)
  {
    const pos = indexMapFor(ordered, 'session_tree');
    const guard = ['fence-goal-navigation-start'];
    const prepare = ['restore-autocompact-navigation'];
    const normal = [
      'lint-restore-review-state-after-navigation',
      'story-target-recovery',
      'task-reset-reminders-after-navigation',
      'team-reset-roster-after-navigation',
    ];
    const settle = ['restore-goal-navigation'];
    const finalize = ['autostop-recheck-session-tree'];
    for (const g of guard)
      for (const x of [...prepare, ...normal, ...settle, ...finalize])
        assertBeforeIfBoth(pos, 'session_tree', g, x, label);
    for (const p of prepare)
      for (const x of [...normal, ...settle, ...finalize]) assertBeforeIfBoth(pos, 'session_tree', p, x, label);
    for (const n of normal)
      for (const x of [...settle, ...finalize]) assertBeforeIfBoth(pos, 'session_tree', n, x, label);
    for (const s of settle) for (const f of finalize) assertBeforeIfBoth(pos, 'session_tree', s, f, label);
    assertBeforeIfBoth(
      pos,
      'session_tree',
      'task-reset-reminders-after-navigation',
      'team-reset-roster-after-navigation',
      label,
    );
  }

  // agent_end: trace -> author flush
  {
    const pos = indexMapFor(ordered, 'agent_end');
    assertBeforeIfBoth(pos, 'agent_end', 'trace-agent-completion', 'author-flush-guides-after-run', label);
  }

  // agent_settled: normal producers (task -> team) -> settle readers -> autostop finalize
  {
    const pos = indexMapFor(ordered, 'agent_settled');
    const settle = new Set([
      'session-check-child-terminal-report',
      'session-report-sustained-stop',
      'advance-autocompact-settlement',
      'wake-check-settled-run',
      'notification-arm-idle-check',
      'drain-voice-agent-response',
      'assess-goal-run',
    ]);
    const finalize = new Set(['autostop-schedule-idle-check']);
    const normal = [...pos.keys()].filter((name) => !settle.has(name) && !finalize.has(name));
    for (const n of normal) {
      for (const s of settle) assertBeforeIfBoth(pos, 'agent_settled', n, s, label);
      for (const f of finalize) assertBeforeIfBoth(pos, 'agent_settled', n, f, label);
    }
    for (const s of settle) for (const f of finalize) assertBeforeIfBoth(pos, 'agent_settled', s, f, label);
    assertBeforeIfBoth(pos, 'agent_settled', 'task-sync-due-reminders', 'team-publish-summary-and-sync-roster', label);
  }

  // session_shutdown: autostop prepare -> normal drainers -> trace finalize
  {
    const pos = indexMapFor(ordered, 'session_shutdown');
    const prepare = ['autostop-stop-idle-watch'];
    const normal = [
      'mode-drain-pending-updates',
      'cache-flush-session',
      'persist-goal-shutdown',
      'stop-computer-use-session',
      'workflow-release-session-control',
      'lint-persist-review-state-on-shutdown',
    ];
    const finalize = ['trace-session-shutdown'];
    for (const p of prepare) for (const n of normal) assertBeforeIfBoth(pos, 'session_shutdown', p, n, label);
    for (const p of prepare) for (const f of finalize) assertBeforeIfBoth(pos, 'session_shutdown', p, f, label);
    for (const n of normal) for (const f of finalize) assertBeforeIfBoth(pos, 'session_shutdown', n, f, label);
  }
}

const allHooks = loadProductionHooks();
const activeHooks = allHooks.filter((hook) => !DORMANT_HOOK_NAMES.has(hook.name));
const presets = loadPresets();

describe('lifecycleHookOrdering production graph contract', () => {
  it('discovers production hooks across routed and imperative declarations', () => {
    expect(activeHooks.length).toBeGreaterThanOrEqual(100);
    const events = new Set(activeHooks.map((h) => h.event));
    expect(events.size).toBeGreaterThanOrEqual(20);
  });

  it('has zero duplicate (event, name) registrations', () => {
    const seen = new Map<string, string>();
    const duplicates: string[] = [];
    for (const hook of activeHooks) {
      const key = `${hook.event}:${hook.name}`;
      const prev = seen.get(key);
      if (prev) duplicates.push(`${key} (${prev} vs ${hook.file})`);
      else seen.set(key, hook.file);
    }
    expect(duplicates).toEqual([]);
  });

  it('restricts failure: block strictly to operation_before', () => {
    const invalid = activeHooks.filter((hook) => hook.failure === 'block' && hook.event !== 'operation_before');
    expect(invalid).toEqual([]);
  });

  it('declares zero unexpected production concurrent: true flags', () => {
    const concurrentHooks = activeHooks.filter((hook) => hook.concurrent === true).map((h) => `${h.event}:${h.name}`);
    expect(concurrentHooks).toEqual([]);
  });

  it('has zero cycles, contradictory cross-stage edges, or misspelled targets', () => {
    const byEvent = new Map<PoHeadlessEventName, DiscoveredHook[]>();
    for (const hook of activeHooks) {
      const list = byEvent.get(hook.event) ?? [];
      list.push(hook);
      byEvent.set(hook.event, list);
    }

    const errors: Error[] = [];
    planHooks(activeHooks.map(toOwnedHook), (err) => errors.push(err));
    expect(errors.map((e) => e.message)).toEqual([]);

    const danglingTargets: string[] = [];
    const crossStageConflicts: string[] = [];
    for (const [event, hooks] of byEvent) {
      const byName = new Map(hooks.map((h) => [h.name, h]));
      for (const hook of hooks) {
        const hookStage = STAGE_RANK.get(hook.stage ?? 'normal') ?? 2;
        for (const dep of hook.after ?? []) {
          const target = byName.get(dep);
          if (!target) {
            danglingTargets.push(`${event}:${hook.name} after unknown ${dep}`);
            continue;
          }
          const targetStage = STAGE_RANK.get(target.stage ?? 'normal') ?? 2;
          if (targetStage > hookStage) {
            crossStageConflicts.push(
              `${event}:${hook.name} (${hook.stage ?? 'normal'}) after ${dep} (${target.stage ?? 'normal'})`,
            );
          }
        }
        for (const targetName of hook.before ?? []) {
          const target = byName.get(targetName);
          if (!target) {
            danglingTargets.push(`${event}:${hook.name} before unknown ${targetName}`);
            continue;
          }
          const targetStage = STAGE_RANK.get(target.stage ?? 'normal') ?? 2;
          if (targetStage < hookStage) {
            crossStageConflicts.push(
              `${event}:${hook.name} (${hook.stage ?? 'normal'}) before ${targetName} (${target.stage ?? 'normal'})`,
            );
          }
        }
      }
    }
    expect(danglingTargets).toEqual([]);
    expect(crossStageConflicts).toEqual([]);
  });
});

describe('lifecycleHookOrdering preset and host permutation matrix', () => {
  const copilotCases: Array<{ label: string; hooks: () => DiscoveredHook[] }> = [
    {
      label: 'copilot (normal)',
      hooks: () => orderByPackages(activeHooks, buildPresetPackageOrder(presets, 'copilot')),
    },
    {
      label: 'copilot (reversed default packages)',
      hooks: () => orderByPackages(activeHooks, buildPresetPackageOrder(presets, 'copilot', { reverseDefault: true })),
    },
    {
      label: 'copilot (reversed named layers)',
      hooks: () => orderByPackages(activeHooks, buildPresetPackageOrder(presets, 'copilot', { reverseLayers: true })),
    },
    {
      label: 'copilot (reversed per-layer packages)',
      hooks: () =>
        orderByPackages(activeHooks, buildPresetPackageOrder(presets, 'copilot', { reverseLayerPackages: true })),
    },
    {
      label: 'copilot (all reversed)',
      hooks: () =>
        orderByPackages(
          activeHooks,
          buildPresetPackageOrder(presets, 'copilot', {
            reverseDefault: true,
            reverseLayers: true,
            reverseLayerPackages: true,
          }),
        ),
    },
    {
      label: 'copilot (fully reversed hook list)',
      hooks: () => [...activeHooks].reverse(),
    },
    {
      label: 'edge build (po-lint absent)',
      hooks: () => activeHooks.filter((h) => h.pkg !== '@agimon-ai/po-lint').reverse(),
    },
    {
      label: 'minimal preset',
      hooks: () => orderByPackages(activeHooks, buildPresetPackageOrder(presets, 'minimal')),
    },
    {
      label: 'examples preset',
      hooks: () => orderByPackages(activeHooks, buildPresetPackageOrder(presets, 'examples')),
    },
  ];

  for (const seed of [1, 7, 42, 99, 2026, 31337, 8675309, 123456, 654321, 987654]) {
    copilotCases.push({
      label: `seeded shuffle #${seed}`,
      hooks: () => seededShuffle(activeHooks, seed),
    });
  }

  for (const testCase of copilotCases) {
    it(`satisfies all ordering invariants under ${testCase.label}`, () => {
      const errors: Error[] = [];
      const { ordered } = planHooks(testCase.hooks().map(toOwnedHook), (err) => errors.push(err));
      expect(errors.map((e) => e.message)).toEqual([]);
      assertMandatoryOrderingInvariants(ordered, testCase.label);
    });
  }

  it('satisfies ordering invariants across all subsets of session_compact', () => {
    const group = activeHooks.filter((h) => h.event === 'session_compact');
    expect(group.length).toBeGreaterThanOrEqual(5);
    for (const subset of allSubsets(group)) {
      const reversed = [...subset].reverse();
      const errors: Error[] = [];
      const { ordered } = planHooks(reversed.map(toOwnedHook), (err) => errors.push(err));
      expect(errors).toEqual([]);
      assertMandatoryOrderingInvariants(ordered, `session_compact subset(${subset.length})`);
    }
  });

  it('satisfies ordering invariants across all subsets of session_ready', () => {
    const group = activeHooks.filter((h) => h.event === 'session_ready');
    expect(group.length).toBeGreaterThanOrEqual(5);
    for (const subset of allSubsets(group)) {
      const reversed = [...subset].reverse();
      const errors: Error[] = [];
      const { ordered } = planHooks(reversed.map(toOwnedHook), (err) => errors.push(err));
      expect(errors).toEqual([]);
      assertMandatoryOrderingInvariants(ordered, `session_ready subset(${subset.length})`);
    }
  });

  it('satisfies ordering invariants for partial agent_settled subsets (producer, consumer, pair, omitted intermediate)', () => {
    const settled = activeHooks.filter((h) => h.event === 'agent_settled');
    const byName = new Map(settled.map((h) => [h.name, h]));
    const pick = (...names: string[]) => names.map((n) => byName.get(n)).filter((h): h is DiscoveredHook => !!h);
    const scenarios: Array<[string, DiscoveredHook[]]> = [
      ['producer alone', pick('task-sync-due-reminders')],
      ['consumer alone', pick('assess-goal-run')],
      ['producer + autostop', pick('autostop-schedule-idle-check', 'lint-settle-pending-reviews')],
      [
        'omitted task intermediate',
        pick('autostop-schedule-idle-check', 'wake-check-settled-run', 'team-publish-summary-and-sync-roster'),
      ],
      ['full reversed', [...settled].reverse()],
    ];
    for (const [label, subset] of scenarios) {
      const errors: Error[] = [];
      const { ordered } = planHooks(subset.map(toOwnedHook), (err) => errors.push(err));
      expect(errors).toEqual([]);
      assertMandatoryOrderingInvariants(ordered, `agent_settled: ${label}`);
    }
  });
});

describe('lifecycleHookOrdering synthetic planner invariants', () => {
  it('preserves registration order for unrelated same-stage observers', () => {
    const make = (name: string): Owned<PoHeadlessHook> => ({
      source: 'fixture',
      value: { event: 'agent_settled', name, handle: () => undefined },
    });
    const errors: Error[] = [];
    const { ordered } = planHooks([make('alpha'), make('beta'), make('gamma')], (err) => errors.push(err));
    expect(errors).toEqual([]);
    expect(ordered.map((h) => h.value.name)).toEqual(['alpha', 'beta', 'gamma']);
  });

  it('ignores absent optional targets without reporting errors or dropping hooks', () => {
    const errors: Error[] = [];
    const { ordered } = planHooks(
      [
        {
          source: 'fixture',
          value: {
            event: 'session_compact',
            name: 'consumer',
            after: ['missing-optional-producer'],
            handle: () => undefined,
          },
        },
      ],
      (err) => errors.push(err),
    );
    expect(errors).toEqual([]);
    expect(ordered.map((h) => h.value.name)).toEqual(['consumer']);
  });

  it('orders guard before normal even when registered after normal', () => {
    const errors: Error[] = [];
    const { ordered } = planHooks(
      [
        {
          source: 'fixture',
          value: { event: 'before_agent_start', name: 'normal-contributor', handle: () => undefined },
        },
        {
          source: 'fixture',
          value: {
            event: 'before_agent_start',
            name: 'guard-check',
            stage: 'guard',
            handle: () => undefined,
          },
        },
      ],
      (err) => errors.push(err),
    );
    expect(errors).toEqual([]);
    expect(ordered.map((h) => h.value.name)).toEqual(['guard-check', 'normal-contributor']);
  });
});
