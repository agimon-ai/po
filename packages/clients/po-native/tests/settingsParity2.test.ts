import type { SettingsSectionContribution } from '@agimon-ai/po-core/web';
import { BUILTIN_THEMES } from '@agimon-ai/po-theme';
import type { RepositorySettingsView } from '@agimon-ai/po-web-dashboard/types';
import { describe, expect, it, vi } from 'vitest';

import type { MetricsReport } from '../src/services/settingsApi';

vi.mock('@react-navigation/native', () => ({ useFocusEffect: vi.fn() }));
vi.mock('react-native', () => ({ Alert: {}, Linking: {}, Pressable: 'Pressable', Text: 'Text', View: 'View' }));
vi.mock('react-native-unistyles', () => ({
  // Every style is callable too, so variant styles such as `styles.chip(active)` render in the mock.
  StyleSheet: { create: () => new Proxy({}, { get: () => () => ({}) }) },
  UnistylesRuntime: { setAdaptiveThemes: vi.fn(), setTheme: vi.fn() },
}));
vi.mock('@agimon-ai/po-native-components', () => ({
  Button: 'Button',
  Panel: 'Panel',
  Badge: 'Badge',
  CheckIcon: 'CheckIcon',
  Dot: 'Dot',
  ModelChoice: 'ModelChoice',
  SegmentedControl: 'SegmentedControl',
}));
vi.mock('expo-secure-store', () => ({ getItemAsync: vi.fn(), setItemAsync: vi.fn().mockResolvedValue(undefined) }));
// These tests exercise settings summaries and drafts, not the coordination transport or device trust.
vi.mock('../src/app/orgChart', () => ({ reviewForWorkspace: vi.fn(), useCoordination: vi.fn() }));
vi.mock('../src/services/deviceTrust', () => ({ hostDisplayName: vi.fn() }));
vi.mock('../src/services/settingsApi', () => ({
  NOT_INSTALLED: 'not-installed',
  readMetrics: vi.fn(),
  readIssues: vi.fn(),
  readSettingsConfig: vi.fn(),
  writeSettingsValues: vi.fn(),
}));

const { originOf, sectionSummary } = await import('../src/screens/ContributedSettingsScreen');
const { saveRequestOf, formOf } = await import('../src/screens/GitRemoteScreen');
const { formatTokens } = await import('../src/screens/MetricsScreen');
const { imagesSummary } = await import('../src/screens/ImagesScreen');
const { mcpSummary, overridesSummary } = await import('../src/screens/WorkspaceSettingsScreen');

const PLAN: SettingsSectionContribution = {
  id: 'plan',
  label: 'planning',
  detail: '',
  fields: [
    {
      id: 'thinking',
      label: 'main thinking',
      kind: 'select',
      keyPath: ['plan', 'thinking'],
      options: [{ value: 'high', label: 'High' }],
    },
    { id: 'dir', label: 'plans directory', kind: 'text', keyPath: ['plan', 'dir'] },
  ],
};

describe('originOf', () => {
  it('names where a value came from only when it matters', () => {
    expect(originOf(undefined, 'host', false)).toBeUndefined();
    expect(originOf({ origin: 'default', scope: 'both' }, 'repository', false)).toBeUndefined();
    expect(originOf({ origin: 'host', scope: 'both', value: 'x' }, 'repository', false)).toBe('from-host');
    expect(originOf({ origin: 'repository', scope: 'both', value: 'x' }, 'repository', false)).toBe('set-here');
    expect(originOf({ origin: 'host', scope: 'both', value: 'x' }, 'host', false)).toBeUndefined();
    expect(originOf({ origin: 'host', scope: 'both', value: 'x' }, 'host', true)).toBe('unsaved');
  });
});

describe('fromGlobal precedence', () => {
  const fromGlobal = { origin: 'default', scope: 'both', value: 'en', fromGlobal: true } as const;
  it('names a Global value before the default origin silences it', () => {
    expect(originOf(fromGlobal, 'host', false)).toBe('from-global');
    expect(originOf(fromGlobal, 'repository', false)).toBe('from-global');
    expect(originOf(fromGlobal, 'host', true)).toBe('unsaved');
  });
  it('summarises a Global value instead of the defaults', () => {
    expect(sectionSummary(PLAN, { 'plan.thinking': { ...fromGlobal, value: 'high' } })).toBe(
      'Main thinking: High · From Global',
    );
  });
  it('says From Global for a workspace section that sets nothing itself', () => {
    expect(overridesSummary(PLAN, { 'plan.thinking': { ...fromGlobal, value: 'high' } })).toBe('From Global');
    expect(overridesSummary(PLAN, {})).toBe('Uses the computer values');
    expect(overridesSummary(PLAN, { 'plan.dir': { origin: 'repository', scope: 'both', value: '.po/plans' } })).toBe(
      '1 set here',
    );
  });
});

describe('sectionSummary', () => {
  it('reads the first set value by its option label', () => {
    expect(sectionSummary(PLAN, undefined)).toBeUndefined();
    expect(sectionSummary(PLAN, {})).toBe('Uses the defaults');
    expect(sectionSummary(PLAN, { 'plan.thinking': { origin: 'host', scope: 'both', value: 'high' } })).toBe(
      'Main thinking: High',
    );
    expect(sectionSummary(PLAN, { 'plan.dir': { origin: 'repository', scope: 'both', value: '.po/plans' } })).toBe(
      'Plans directory: .po/plans',
    );
  });
});

describe('git remote form', () => {
  it('keeps the saved token when the field is left blank', () => {
    const form = formOf({ method: 'https', https: { host: 'github.com', username: 'po', hasToken: true } });
    expect(saveRequestOf(form)).toEqual({ method: 'https', host: 'github.com', username: 'po' });
    expect(saveRequestOf({ ...form, token: 't' })).toEqual({
      method: 'https',
      host: 'github.com',
      username: 'po',
      token: 't',
    });
  });

  it('sends a key path only when one is typed', () => {
    const form = formOf({ method: 'ssh' });
    expect(saveRequestOf(form)).toEqual({ method: 'ssh' });
    expect(saveRequestOf({ ...form, keyPath: ' ~/.ssh/id ' })).toEqual({ method: 'ssh', keyPath: '~/.ssh/id' });
    expect(saveRequestOf({ ...form, method: 'none' })).toEqual({ method: 'none' });
  });
});

describe('summaries', () => {
  it('formats tokens as the web does and never invents a zero', () => {
    expect(formatTokens(4_200_000)).toBe('4.2M');
    expect(formatTokens(310_000)).toBe('310.0k');
    expect(formatTokens(96)).toBe('96');
    expect(formatTokens(undefined)).toBe('Not reported');
  });

  it('says how images and MCP stand in one line', () => {
    expect(imagesSummary({ autoResize: true, maxDimension: 2000, minDimension: 256, maxAllowedDimension: 2048 })).toBe(
      'Resize to 2000 px',
    );
    expect(imagesSummary({ autoResize: false, maxDimension: 2000, minDimension: 256, maxAllowedDimension: 2048 })).toBe(
      'Sent at full size',
    );
    expect(
      mcpSummary({
        repositoryId: 'w',
        sync: { fresh: true, reasons: [] },
        servers: [],
        droppedServers: [],
        diagnostics: [],
      }),
    ).toEqual({ text: '0 servers · Up to date', fresh: true });
  });
});

// A deterministic hook runner: renders and effect cleanup are explicit, so reads can resolve out of order.
const hooks = vi.hoisted(() => ({ slots: [] as unknown[], cursor: 0, effects: [] as (() => void)[] }));
vi.mock('react', async (original) => {
  const react = await original<typeof import('react')>();
  const same = (a: unknown[], b: unknown[]) => a.length === b.length && a.every((value, i) => value === b[i]);
  return {
    ...react,
    useState: (initial: unknown) => {
      const i = hooks.cursor++;
      if (!(i in hooks.slots)) hooks.slots[i] = initial;
      return [
        hooks.slots[i],
        (value: unknown) => {
          hooks.slots[i] = typeof value === 'function' ? value(hooks.slots[i]) : value;
        },
      ];
    },
    useRef: (initial: unknown) => {
      const i = hooks.cursor++;
      return hooks.slots[i] ?? (hooks.slots[i] = { current: initial });
    },
    useCallback: (fn: unknown, deps: unknown[]) => {
      const i = hooks.cursor++;
      const old = hooks.slots[i] as { fn: unknown; deps: unknown[] } | undefined;
      if (!old || !same(old.deps, deps)) hooks.slots[i] = { fn, deps };
      return (hooks.slots[i] as { fn: unknown }).fn;
    },
    useEffect: (fn: () => (() => void) | void, deps: unknown[]) => {
      const i = hooks.cursor++;
      const old = hooks.slots[i] as { deps: unknown[]; cleanup?: () => void } | undefined;
      if (!old || !same(old.deps, deps))
        hooks.effects.push(() => {
          old?.cleanup?.();
          hooks.slots[i] = { deps, cleanup: fn() };
        });
    },
  };
});
// The appearance store reads 'system'; an object store, as the request cache is, answers its selector.
vi.mock('@tanstack/react-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-store')>()),
  useStore: (store: { state: unknown }, select?: (state: unknown) => unknown) =>
    select && typeof store.state === 'object' && store.state !== null ? select(store.state) : 'system',
}));

function renderHook<T>(render: () => T): T {
  hooks.cursor = 0;
  const result = render();
  hooks.effects.splice(0).forEach((effect) => effect());
  return result;
}
function resetHooks() {
  hooks.slots = [];
  hooks.effects = [];
  hooks.cursor = 0;
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

type Props = {
  [key: string]: unknown;
  onPress: () => void;
  title?: string;
  label?: string;
  hint?: string;
  children?: unknown;
  badge?: unknown;
  disabled?: boolean;
  selected?: boolean;
  accessibilityRole?: string;
};
type Element = { type: unknown; props: Props };
function elements(node: unknown): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== 'object' || !('props' in node)) return [];
  const element = node as Element;
  const expand =
    typeof element.type === 'function' && ['FieldGroup', 'FieldControl', 'ResetValue'].includes(element.type.name);
  return [
    element,
    ...elements(expand ? (element.type as Function)(element.props) : [element.props.children, element.props.badge]),
  ];
}

const api = await import('../src/services/settingsApi');
const { WorkspaceDefaultsScreen } = await import('../src/screens/WorkspaceSettingsScreen');
const { ContributedSettingsScreen } = await import('../src/screens/ContributedSettingsScreen');
const { useMetrics, MetricsScreen } = await import('../src/screens/MetricsScreen');
const { useAppearance } = await import('../src/screens/AppearanceScreen');

describe('reviewer regressions', () => {
  it('keeps an empty domain selection distinct from inheritance', () => {
    const onChange = vi.fn();
    const tree = WorkspaceDefaultsScreen({
      settings: {
        selection: { preset: {}, domains: { repository: ['design'] }, profile: {} },
        catalogs: { presets: [], domains: [{ name: 'design' }], profiles: [] },
      } as unknown as RepositorySettingsView,
      changes: {},
      busy: false,
      onChange,
      onSave: vi.fn(),
      onDiscard: vi.fn(),
      onRetry: vi.fn(),
    });
    const nodes = elements(tree);
    nodes.find((node) => node.props.accessibilityRole === 'checkbox')!.props.onPress();
    expect(onChange).toHaveBeenLastCalledWith({ domains: [] });
    nodes.filter((node) => node.props.title === 'Inherit')[1]!.props.onPress();
    expect(onChange).toHaveBeenLastCalledWith({ domains: null });
    nodes.find((node) => node.props.title === 'No domains')!.props.onPress();
    expect(onChange).toHaveBeenLastCalledWith({ domains: [] });
  });

  it.each(['host', 'repository'] as const)('resets editable cards and toggles at %s scope through drafts', (scope) => {
    const fields = [
      { ...PLAN.fields[0]!, presentation: 'cards' as const },
      { id: 'enabled', label: 'enabled', kind: 'toggle' as const, keyPath: ['plan', 'enabled'] },
    ];
    const onDraft = vi.fn();
    const props = {
      section: { ...PLAN, fields },
      scope,
      repoRoot: '/repo',
      config: {
        repoRoot: '/repo',
        hashes: { host: 'g', repository: 'r' },
        values: {
          'plan.thinking': { origin: scope, scope: 'both' as const, value: 'high' },
          'plan.enabled': { origin: scope, scope: 'both' as const, value: 'false' },
        },
      },
      drafts: {},
      models: [],
      busy: false,
      onDraft,
      onSave: vi.fn(),
      onDiscard: vi.fn(),
      onReload: vi.fn(),
    };
    const resets = elements(ContributedSettingsScreen(props)).filter(
      (node) => node.props.children === (scope === 'host' ? 'Use the default' : 'Use the computer value'),
    );
    expect(resets).toHaveLength(2);
    resets.forEach((node) => node.props.onPress());
    expect(onDraft).toHaveBeenCalledWith(fields[0], null);
    expect(onDraft).toHaveBeenCalledWith(fields[1], null);
    expect(
      elements(ContributedSettingsScreen({ ...props, drafts: { 'plan.thinking': null, 'plan.enabled': null } })).filter(
        (node) =>
          'onPress' in node.props &&
          node.props.children === (scope === 'host' ? 'Use the default' : 'Use the computer value'),
      ),
    ).toHaveLength(0);
    const locked = {
      ...props,
      config: {
        ...props.config,
        values: {
          'plan.thinking': {
            ...props.config.values['plan.thinking'],
            scope: scope === 'host' ? ('repository' as const) : ('host' as const),
          },
          'plan.enabled': {
            ...props.config.values['plan.enabled'],
            scope: scope === 'host' ? ('repository' as const) : ('host' as const),
          },
        },
      },
    };
    expect(
      elements(ContributedSettingsScreen(locked)).filter(
        (node) => node.props.children === (scope === 'host' ? 'Use the default' : 'Use the computer value'),
      ),
    ).toHaveLength(0);
    expect(
      elements(ContributedSettingsScreen({ ...props, busy: true }))
        .filter((node) => node.props.children === (scope === 'host' ? 'Use the default' : 'Use the computer value'))
        .every((node) => node.props.disabled),
    ).toBe(true);
  });

  it('draws a model field as one Model choice that edits both keys, resets both, and shows its origin', async () => {
    const { modelChoiceDrafts, plannedSettingsWrites } = await import('@agimon-ai/po-web-dashboard/core');
    const field = {
      id: 'model',
      label: 'summarization model',
      kind: 'model' as const,
      keyPath: ['modes', 'autocompact', 'model'],
      thinkingKeyPath: ['modes', 'autocompact', 'thinking'],
      defaultTier: 'fast' as const,
    };
    const onDraft = vi.fn();
    const onModelDraft = vi.fn();
    const props = {
      section: { id: 'autocompact', label: 'autocompact', detail: '', fields: [field] },
      scope: 'repository' as const,
      repoRoot: '/repo',
      config: {
        repoRoot: '/repo',
        hashes: { host: 'g', repository: 'r' },
        values: {
          'modes.autocompact.model': { origin: 'repository' as const, scope: 'both' as const, value: 'openai/gpt-5' },
          'modes.autocompact.thinking': { origin: 'repository' as const, scope: 'both' as const, value: 'low' },
        },
      },
      drafts: {},
      models: [],
      tiers: {
        fast: { models: ['vertex-gemini/gemini-helium:off'] },
        standard: { models: [] },
        strong: { models: [] },
      },
      busy: false,
      onDraft,
      onModelDraft,
      onSave: vi.fn(),
      onDiscard: vi.fn(),
      onReload: vi.fn(),
    };
    const nodes = elements(ContributedSettingsScreen(props));
    const choice = nodes.find((node) => node.type === 'ModelChoice')!;
    expect(choice.props).toMatchObject({
      value: 'openai/gpt-5',
      thinking: 'low',
      defaultTier: 'fast',
      hasThinking: true,
    });
    expect(choice.props.tiers).toBe(props.tiers);
    const row = nodes.find((node) => node.props.title === 'Summarization model')!;
    expect(elements(row.props.description).some((node) => node.props.kind === 'set-here')).toBe(true);
    (choice.props.onChange as (next: unknown) => void)({ model: 'standard', thinking: null });
    expect(onModelDraft).toHaveBeenCalledWith(field, { model: 'standard', thinking: null });
    (choice.props.onReset as () => void)();
    expect(onDraft).toHaveBeenCalledWith(field, null);
    // The phone saves through the same two-key drafts as the web page: one batch, both keys.
    const writes = plannedSettingsWrites({
      fields: [field],
      drafts: modelChoiceDrafts(field, {}, { model: 'standard', thinking: null }),
      scope: 'repository',
      repoRoot: '/repo',
      startingHash: 'r',
    }).map(({ keyPath, value }) => [keyPath.join('.'), value]);
    expect(writes).toEqual([
      ['modes.autocompact.model', 'standard'],
      ['modes.autocompact.thinking', null],
    ]);
    expect(modelChoiceDrafts(field, {}, null)).toEqual({
      'modes.autocompact.model': null,
      'modes.autocompact.thinking': null,
    });
  });

  it.each(['model', 'provider', 'agent', 'session'] as const)(
    'uses only applied session focus for %s issues',
    async (dimension) => {
      resetHooks();
      const report = {
        dimension,
        period: 'week',
        focus: 'applied',
        issuesAvailable: true,
        totals: { totalTokens: 0 },
        timeline: [],
        groups: [],
        tools: [],
      } as unknown as MetricsReport;
      vi.mocked(api.readMetrics).mockResolvedValue({ report });
      vi.mocked(api.readIssues).mockResolvedValue({ samples: [] });
      renderHook(useMetrics);
      await Promise.resolve();
      expect(api.readIssues).toHaveBeenLastCalledWith(dimension === 'session' ? 'applied' : undefined, {});
      const model = renderHook(useMetrics);
      const issues = elements(MetricsScreen(model)).find((node) => node.props.label === 'Issues');
      expect(issues?.props.hint).toContain(dimension === 'session' ? 'session applied' : 'all sessions');
    },
  );

  it('ignores stale appearance reads and saves only with the selected target hash', async () => {
    resetHooks();
    const first = deferred<unknown>();
    const second = deferred<unknown>();
    type Read = ReturnType<typeof api.readSettingsConfig>;
    vi.mocked(api.readSettingsConfig)
      .mockReturnValueOnce(first.promise as Read)
      .mockReturnValueOnce(second.promise as Read);
    const repositories = [{ id: 'w', name: 'Workspace', path: '/repo', active: true }];
    const render = () => useAppearance(repositories, vi.fn());
    let model = renderHook(render);
    model.onTarget('w');
    model = renderHook(render);
    model.onFallback();
    expect(api.writeSettingsValues).not.toHaveBeenCalled();
    second.resolve({ config: { hashes: { host: 'g', repository: 'new' }, values: {} } });
    for (let i = 0; i < 6; i++) await Promise.resolve();
    first.resolve({ config: { hashes: { host: 'stale', repository: 'stale' }, values: {} } });
    for (let i = 0; i < 6; i++) await Promise.resolve();
    model = renderHook(render);
    expect(model.loaded).toBe(true);
    vi.mocked(api.writeSettingsValues).mockReturnValue(new Promise(() => {}));
    model.onFallback();
    expect(api.writeSettingsValues).toHaveBeenLastCalledWith(
      {
        repoRoot: '/repo',
        scope: 'repository',
        edits: [{ keyPath: ['native', 'template'], value: null }],
        expectedHash: 'new',
      },
      'w',
    );
  });
});

describe('appearance themes', () => {
  it('offers follow-phone, then each shipped theme under its scheme', async () => {
    const { AppearanceScreen } = await import('../src/screens/AppearanceScreen');
    const onTheme = vi.fn();
    const nodes = elements(
      AppearanceScreen({
        theme: 'dark',
        onTheme,
        backdrop: { backdrops: [], current: 'none', busy: false, loaded: true, onChoose: vi.fn(), onRetry: vi.fn() },
        target: 'host',
        repositories: [],
        templates: [],
        origin: 'default',
        savedTo: '~/.po/config.yaml',
        busy: false,
        loaded: true,
        onTarget: vi.fn(),
        onChoose: vi.fn(),
        onSetDefault: vi.fn(),
        onFallback: vi.fn(),
        onRetry: vi.fn(),
      }),
    );
    const titles = ['Follow this phone', ...BUILTIN_THEMES.map(({ label }) => label)];
    const choices = nodes.filter((node) => titles.includes(node.props.title ?? ''));
    expect(choices.map((node) => node.props.title)).toEqual(titles);
    expect(choices.map((node) => node.props.selected)).toEqual([false, false, true]);
    choices[1]!.props.onPress();
    expect(onTheme).toHaveBeenCalledWith('light');
    expect(nodes.some((node) => node.props.title === 'Use the phone language')).toBe(false);
  });
});

describe('language', () => {
  it('follows the phone, then English, then each pack, and names the choice for Settings', async () => {
    const { LanguageScreen, languageLabel } = await import('../src/screens/LanguageScreen');
    const onLocale = vi.fn();
    const locales = [{ name: 'vi', nativeLabel: 'Tiếng Việt' }];
    const nodes = elements(LanguageScreen({ locales, onLocale }));
    const titles = ['Use the phone language', 'English', 'Tiếng Việt'];
    const choices = nodes.filter((node) => titles.includes(node.props.title ?? ''));
    expect(choices.map((node) => node.props.title)).toEqual(titles);
    expect(choices.map((node) => node.props.selected)).toEqual([true, false, false]);
    choices[2]!.props.onPress();
    expect(onLocale).toHaveBeenCalledWith('vi');
    expect([undefined, 'en', 'vi'].map((tag) => languageLabel(tag, locales))).toEqual(titles);
  });
});
