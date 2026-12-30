import { readFileSync } from 'node:fs';

import { defineNativePlugin, registerLocaleCatalog, resetLocaleForTests, setLocale } from '@agimon-ai/po-core/native';
import type { ComponentProps, ReactElement, ReactNode } from 'react';
import ts from 'typescript';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const hooks = vi.hoisted(() => ({
  cursor: 0,
  values: [] as unknown[],
  effect: undefined as (() => void | (() => void)) | undefined,
  effects: [] as (() => void | (() => void))[],
  connected: true,
}));
vi.mock('@agimon-ai/po-core/native', async (original) => {
  const actual = await original<typeof import('@agimon-ai/po-core/native')>();
  return { ...actual, useT: () => actual.t };
});
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useMemo: (fn: () => unknown) => fn(),
  useCallback: (fn: () => unknown) => fn,
  useRef: (initial: unknown) => {
    const index = hooks.cursor++;
    if (!(index in hooks.values)) hooks.values[index] = { current: initial };
    return hooks.values[index];
  },
  useEffect: (fn: typeof hooks.effect) => {
    hooks.effect = fn;
    if (fn) hooks.effects.push(fn);
  },
  useState: (initial: unknown) => {
    const index = hooks.cursor++;
    if (!(index in hooks.values)) hooks.values[index] = initial;
    return [
      hooks.values[index],
      (next: unknown) => {
        hooks.values[index] =
          typeof next === 'function' ? (next as (prev: unknown) => unknown)(hooks.values[index]) : next;
      },
    ];
  },
  useSyncExternalStore: (_sub: unknown, snap: () => unknown) => snap(),
}));
vi.mock('react-native', () => ({
  AppState: { currentState: 'active', addEventListener: () => ({ remove: () => undefined }) },
  Pressable: 'Pressable',
  Text: 'Text',
  View: 'View',
  ScrollView: 'ScrollView',
}));
vi.mock('react-native-unistyles', () => ({
  StyleSheet: {
    create: () => ({
      optionLabel: () => ({}),
      tab: () => ({}),
      tabText: () => ({}),
      summary: () => ({}),
    }),
  },
}));
vi.mock('@agimon-ai/po-native-components', () => ({
  AudioLinesIcon: 'AudioLinesIcon',
  HelpIcon: 'HelpIcon',
  TargetIcon: 'TargetIcon',
  ListIcon: 'ListIcon',
  SlidersIcon: 'SlidersIcon',
  Switch: 'Switch',
  Progress: 'Progress',
  Button: 'Button',
  selectionTick: vi.fn(),
  LockIcon: 'LockIcon',
  CheckIcon: 'CheckIcon',
  ChevronRightIcon: 'ChevronRightIcon',
  Badge: 'Badge',
  BoxIcon: 'BoxIcon',
  ChevronDownIcon: 'ChevronDownIcon',
  EmptyState: 'EmptyState',
  InfoStrip: 'InfoStrip',
  LoadingState: 'LoadingState',
  TabBadge: 'TabBadge',
  SearchIcon: 'SearchIcon',
  fontOf: () => '',
  Input: 'Input',
  Label: 'Label',
  Sheet: 'Sheet',
  SheetBody: 'SheetBody',
  SheetContent: 'SheetContent',
  SheetHeader: 'SheetHeader',
  SheetTitle: 'SheetTitle',
  SheetList: 'SheetList',
  Spinner: 'Spinner',
  ActivityIcon: 'ActivityIcon',
  IconColorContext: { Provider: 'IconColorProvider' },
  LightbulbIcon: 'LightbulbIcon',
}));
vi.mock('@agimon-ai/po-native-dashboard', () => ({ SwitchNotice: 'SwitchNotice' }));
vi.mock('@tanstack/react-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-store')>()),
  useStore: vi.fn(<State, Selected>(store: { state: State }, selector: (state: State) => Selected) =>
    selector(store.state),
  ),
}));
vi.mock('@agimon-ai/po-web-dashboard/core', async (original) => ({
  ...(await original<typeof import('@agimon-ai/po-web-dashboard/core')>()),
  holdVoiceSession: vi.fn(() => vi.fn()),
  useDockFaces: vi.fn(() => []),
  useActivityAttention: (id: string) =>
    id === 'late-approval'
      ? { waitingCount: 1, actionableGroups: ['approval'] }
      : id === 'attention-order'
        ? { waitingCount: 2, actionableGroups: ['feedback', 'approval'] }
        : { waitingCount: 0, actionableGroups: [] },
  useDockFaceBadges: vi.fn(() => ({})),
  useActivityGroups: vi.fn((statuses: Record<string, string>) =>
    Object.entries(statuses).map(([name, summary]) => ({ name, summary, active: Boolean(summary) })),
  ),
  loadModelChoices: vi.fn(),
  loadSettingOptions: vi.fn(),
  pickSetting: vi.fn(),
  pickMode: vi.fn(),
  selectFastMode: vi.fn(),
  selectModel: vi.fn(),
  selectThinkingLevel: vi.fn(),
  runCommand: vi.fn(),
  toggleMode: vi.fn(async () => undefined),
  answerDialogValue: vi.fn(),
  cancelDialog: vi.fn(),
  setPendingMenu: vi.fn(),
  useAssistantWake: vi.fn(() => ({ settings: undefined, error: '' })),
}));
vi.mock('../src/services/sessionRuntime', () => ({
  whenConnected: (_id: string, run: () => void) => {
    if (hooks.connected) run();
    return hooks.connected;
  },
}));
vi.mock('../src/services/hostActions', () => ({ listHistory: vi.fn(), resumeThread: vi.fn() }));
vi.mock('../src/services/sessionProfiles', () => ({
  loadSessionProfiles: vi.fn(),
  selectSessionProfile: vi.fn(),
  profileChoices: vi.fn((catalog, current) => [
    { key: '', label: 'None', on: current !== undefined && !current },
    ...catalog.profiles.map((profile: { name: string; identity?: { name?: string; role?: string } }) => ({
      key: profile.name,
      label: profile.identity?.name ?? profile.name,
      hint: profile.identity?.role,
      on: profile.name === current,
    })),
  ]),
}));

import { nativeApiTransport } from '@agimon-ai/po-core/web';
import { nativeSlotProps } from '@agimon-ai/po-native-dashboard/slotProps';
import {
  answerDialogValue,
  cancelDialog,
  clearPendingNoticeFocus,
  HOST_SLOTS,
  installWebPlugins,
  peekPendingNoticeFocus,
  resetWebPlugins,
  setPendingMenu,
  setPendingNoticeFocus,
  menuStore,
  runCommand,
  toggleMode,
  loadModelChoices,
  loadSettingOptions,
  pickSetting,
  pickMode,
  selectModel,
  selectThinkingLevel,
  sessionStoreFor,
  setSessionStreamed,
  dropSessionStore,
  ToolRendererBoundary,
  useAssistantWake,
  useDockFaces,
} from '@agimon-ai/po-web-dashboard/core';
import { useStore } from '@tanstack/react-store';

import { ActivitySheet } from '../src/components/ActivitySheet';
import { ContextFace, ContextFaceView } from '../src/components/ContextFace';
import { ResumeSheetView as PureResumeView } from '../src/components/ResumeSheetView';
import {
  SessionChoicesView as PureChoicesView,
  SessionOptionRow as PureOptionRow,
} from '../src/components/SessionChoicesView';
import { SessionChoicesView, SessionOptionRow, SessionOptionsSheet } from '../src/components/SessionOptionsSheet';
import { NewSessionSheet, ResumeSheet, ResumeSheetView } from '../src/components/SessionSheets';
import { listHistory, resumeThread } from '../src/services/hostActions';
import { loadSessionProfiles, profileChoices, selectSessionProfile } from '../src/services/sessionProfiles';

it('uses the plain pathless form for workspace-free targets', () => {
  const target = { hostId: 'chosen' };
  const context = {
    workspaceId: '',
    workspaceRoot: '',
    close: vi.fn(),
    createPlain: vi.fn(),
    openCreated: vi.fn(),
    requestWithStepUp: vi.fn(),
  };
  const sheet = NewSessionSheet({ target, context: () => context, slotProps: () => nativeSlotProps('', {}, vi.fn()) });
  const plain = sheet.props.children.props.children;
  expect(plain.props.hideWorkspace).toBe(true);
  expect(plain.key).toBe('general:chosen');
});

it('shares the pure presentation exports without pulling host services into their runtime imports', () => {
  expect(SessionChoicesView).toBe(PureChoicesView);
  expect(SessionOptionRow).toBe(PureOptionRow);
  expect(ResumeSheetView).toBe(PureResumeView);
  for (const name of ['SessionChoicesView', 'ResumeSheetView']) {
    const source = readFileSync(new URL(`../src/components/${name}.tsx`, import.meta.url), 'utf8');
    const output = ts.transpileModule(source, {
      compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext },
    }).outputText;
    const parsed = ts.createSourceFile(`${name}.js`, output, ts.ScriptTarget.Latest, true);
    const imports = parsed.statements
      .filter(ts.isImportDeclaration)
      .map((entry) => (ts.isStringLiteral(entry.moduleSpecifier) ? entry.moduleSpecifier.text : ''));
    expect(imports.sort()).toEqual([
      '@agimon-ai/po-core/native',
      '@agimon-ai/po-native-components',
      'react-native',
      'react-native-unistyles',
      'react/jsx-runtime',
    ]);
  }
  const story = readFileSync(new URL('../src/screens/NativeListsDesign.stories.tsx', import.meta.url), 'utf8');
  expect(story).toContain("from '../components/SessionChoicesView'");
  expect(story).toContain("from '../components/ResumeSheetView'");
  expect(story).not.toMatch(/from ['"].*\/(SessionOptionsSheet|SessionSheets)['"]/u);
});

it('keeps one modal content owner when switching Activity and Context faces', () => {
  const input = {
    sessionId: 'sheet-test',
    open: true,
    onOpenChange: vi.fn(),
    slotProps: {} as ComponentProps<typeof ActivitySheet>['slotProps'],
  };
  hooks.cursor = 0;
  hooks.values = [{ 'sheet-test': 'activity' }];
  const activity = ActivitySheet(input).props.children;
  hooks.cursor = 0;
  hooks.values = [{ 'sheet-test': 'context' }];
  const context = ActivitySheet(input).props.children;
  expect(activity.type).toBe('SheetContent');
  expect(context.type).toBe(activity.type);
  expect(activity.key).toBeNull();
  expect(context.key).toBeNull();
  expect(activity.props.scrollable).toBe(true);
  expect(context.props.scrollable).toBe(false);
  expect(context.props.children.props.embedded).toBe(true);
});
describe('contributed Activity sheet faces', () => {
  const Panel = () => null;
  const face = { id: 'overview', label: 'Overview', requiredMode: 'review', panel: Panel };
  const input = {
    sessionId: 'sheet-test',
    open: true,
    onOpenChange: vi.fn(),
    slotProps: { ...nativeSlotProps('sheet-test', {}, vi.fn()), activeModes: ['review'] },
  };
  const sheet = (slotProps: ComponentProps<typeof ActivitySheet>['slotProps'] = input.slotProps) => {
    hooks.cursor = 0;
    return ActivitySheet({ ...input, slotProps }).props.children;
  };

  it('waits until native dismissal to focus a question and restores Activity on failure', async () => {
    const focus = vi.fn(async () => false);
    const content = sheet({
      ...input.slotProps,
      transcriptEntry: { focus, subscribe: () => () => {}, isVisible: () => false },
    });
    const activity = content.props.children.props.children[1];
    const pending = activity.props.slotProps.transcriptEntry.focus(input.sessionId, 'question');
    expect(input.onOpenChange).toHaveBeenLastCalledWith(false);
    expect(focus).not.toHaveBeenCalled();
    content.props.onDismiss();
    expect(await pending).toBe(false);
    expect(focus).toHaveBeenCalledWith(input.sessionId, 'question');
    expect(input.onOpenChange).toHaveBeenLastCalledWith(true);
  });

  it('appends eligible faces after host tabs and forwards the native host props unchanged', () => {
    vi.mocked(useDockFaces).mockReturnValue([face]);
    const content = sheet();
    const tabs = content.props.children.props.children[0].props.children[0].props.children;
    expect(
      tabs.map(
        (tab: ReactElement<{ children: [ReactElement<{ children: string }>, ReactNode] }>) =>
          tab.props.children[0].props.children,
      ),
    ).toEqual(['Activity', 'Overview', 'Context']);
    tabs[1].props.onPress();
    const selected = sheet();
    const panel = selected.props.children.props.children[1];
    expect(panel.type).toBe(Panel);
    expect(panel.props).toEqual(input.slotProps);
    expect(selected.type).toBe(content.type);
    expect(selected.key).toBeNull();
    expect(useDockFaces).toHaveBeenCalledWith(input.sessionId);
  });

  it('uses live session catalogs without stealing focus and falls back when the mode turns off', () => {
    const other = 'sheet-other';
    const catalog = (activation: 'active' | 'inactive') => ({
      version: 1 as const,
      revision: 1,
      modes: [
        {
          id: 'review',
          label: 'Review',
          description: '',
          order: 0,
          activation,
          condition: 'ready' as const,
          actions: [],
        },
      ],
    });
    const update = (id: string, activation: 'active' | 'inactive') =>
      sessionStoreFor(id).setState((state) => ({ ...state, modes: catalog(activation) }));
    const live = (id = input.sessionId) => sheet(nativeSlotProps(id, {}, vi.fn()));
    const tabs = (content: ReturnType<typeof sheet>) =>
      content.props.children.props.children[0].props.children[0].props.children;
    setSessionStreamed(input.sessionId, true);
    setSessionStreamed(other, true);
    try {
      vi.mocked(useDockFaces).mockReturnValue([face]);
      update(input.sessionId, 'inactive');
      update(other, 'inactive');
      expect(tabs(live())).toHaveLength(2);
      update(input.sessionId, 'active');
      expect(tabs(live())).toHaveLength(3);
      expect(tabs(live())[0].props.accessibilityState.selected).toBe(true);
      expect(tabs(live(other))).toHaveLength(2);
      tabs(live())[1].props.onPress();
      expect(live().props.children.props.children[1].type).toBe(Panel);
      update(input.sessionId, 'inactive');
      expect(tabs(live())).toHaveLength(2);
      expect(tabs(live())[0].props.accessibilityState.selected).toBe(true);
      hooks.effect?.();
      expect(hooks.values[0]).toEqual({ [input.sessionId]: 'activity' });
      update(input.sessionId, 'active');
      setSessionStreamed(input.sessionId, false);
      expect(tabs(live())).toHaveLength(2);
    } finally {
      setSessionStreamed(input.sessionId, false);
      setSessionStreamed(other, false);
      dropSessionStore(input.sessionId);
      dropSessionStore(other);
    }
  });

  it.each([undefined, []])('hides a required-mode face when modes are %s and resets selection to Activity', (modes) => {
    vi.mocked(useDockFaces).mockReturnValue([face]);
    hooks.values = [{ 'sheet-test': 'overview' }];
    const content = sheet({ ...input.slotProps, activeModes: modes });
    const children = content.props.children.props.children;
    const tabList = children[0].props.children[0].props.children;
    expect(tabList).toHaveLength(2);
    expect(tabList[0].props.accessibilityState.selected).toBe(true);
    expect(children[1].type).not.toBe(Panel);
    hooks.effect?.();
    expect(hooks.values[0]).toEqual({ 'sheet-test': 'activity' });
  });

  it('displays Activity fallback without overwriting saved face when a contribution is not mounted yet', () => {
    vi.mocked(useDockFaces).mockReturnValue([]);
    hooks.values = [{ 'sheet-test': 'overview' }];
    const content = sheet();
    expect(
      content.props.children.props.children[0].props.children[0].props.children[0].props.accessibilityState.selected,
    ).toBe(true);
    hooks.effect?.();
    expect(hooks.values[0]).toEqual({ 'sheet-test': 'overview' });
  });

  it('allows an ungated face without modes', () => {
    vi.mocked(useDockFaces).mockReturnValue([{ ...face, requiredMode: undefined }]);
    hooks.values = [{ 'sheet-test': 'overview' }];
    expect(sheet({ ...input.slotProps, activeModes: undefined }).props.children.props.children[1].type).toBe(Panel);
  });

  it('minimizes the Activity sheet without losing the selected face', () => {
    const onOpenChange = vi.fn();
    hooks.cursor = 0;
    const content = ActivitySheet({ ...input, onOpenChange }).props.children;
    const minimize = content.props.children.props.children[0].props.children[1];
    expect(minimize.props.accessibilityLabel).toBe('Minimize');
    minimize.props.onPress();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});

type ChoicesProps = ComponentProps<typeof SessionChoicesView>;
const props = { handoff: 'owner' as const, sessionId: 'sheet-test', open: true, onOpenChange: vi.fn() };
function options(handoff: 'owner' | 'cloud' | 'unavailable' = 'owner') {
  hooks.cursor = 0;
  const mounted = SessionOptionsSheet({ ...props, handoff })!;
  const render = mounted.type as (
    props: typeof mounted.props,
  ) => ReactElement<{ children: ReactElement<ChoicesProps> }>;
  const child = render(mounted.props).props.children;
  expect(child.type).toBe(SessionChoicesView);
  expect(child.key).toBeNull();
  return child.props;
}
function overview() {
  const header = options().header!.props as { children: ReactElement[] };
  return header.children[0]!.props as {
    modes: { key: string; on: boolean; hint?: string; disabled?: boolean }[];
    onToggle: (id: string) => void;
  };
}
function resume(props: ComponentProps<typeof ResumeSheet>) {
  hooks.cursor = 0;
  return ResumeSheet(props).props.children.props as ComponentProps<typeof ResumeSheetView>;
}
const thread = (id: string, updatedAt: string) => ({ id, updatedAt, createdAt: updatedAt, firstMessage: id });

beforeEach(() => {
  hooks.cursor = 0;
  hooks.values = [];
  hooks.effect = undefined;
  hooks.effects = [];
  hooks.connected = true;
  vi.clearAllMocks();
  vi.mocked(useDockFaces).mockReturnValue([]);
  sessionStoreFor(props.sessionId).setState((state) => ({
    ...state,
    settingsSwitch: undefined,
    settingClient: undefined,
    modes: null,
    pinnedModels: [],
    models: [
      { provider: 'openai', id: 'gpt-test', name: 'Not searched', reasoning: true },
      { provider: 'anthropic', id: 'claude-test', name: 'Other', reasoning: true },
    ],
    thinkingLevels: ['off', 'high'],
    statuses: {},
    streaming: false,
    dialog: null,
  }));
  vi.mocked(loadSessionProfiles).mockResolvedValue({ kind: 'ok', catalog: { profiles: [], readiness: 'ready' } });
  vi.mocked(selectSessionProfile).mockResolvedValue({ kind: 'ok', profile: null });
});

describe('session choices', () => {
  it('marks the requested setting pending without changing or enabling the current choice', () => {
    sessionStoreFor(props.sessionId).setState((state) => ({
      ...state,
      settingsSwitch: {
        id: 'pending',
        phase: 'waiting',
        from: { model: ['old'] },
        to: { model: ['new'] },
        retryable: false,
      },
    }));
    const rows = (options().header!.props as { children: ReactNode[] }).children;
    const menu = rows.filter((r) => r && typeof r === 'object' && 'props' in r) as ReactElement<{
      label?: string;
      onPress?: () => void;
      children?: string;
    }>[];
    expect(menu.some((row) => row.props.children === 'Pending: new')).toBe(true);
    for (const label of ['Preset', 'Model', 'Thinking']) {
      const item = menu.find((row) => row.props.label === label);
      expect(item).toBeDefined();
      expect(item?.props.onPress).toBeUndefined();
    }
  });
  it('lists the coordinator role alongside wake settings and both organization links', () => {
    vi.mocked(useAssistantWake).mockReturnValueOnce({
      settings: { revision: 3, overrideMs: 7_200_000, usesProfile: false },
      busy: false,
      error: '',
      save: vi.fn(),
      inheritedLabel: undefined,
      inheritedSource: 'Default',
      minutes: 120,
      summary: '2 hours · Session override',
    });
    const orgChart = vi.fn();
    const profileOrganization = vi.fn();
    hooks.cursor = 0;
    const mounted = SessionOptionsSheet({
      ...props,
      orgChartLink: { label: 'Organization chart & decision controls', onPress: orgChart },
      profileOrganizationLink: { label: 'Tuck · Organization', onPress: profileOrganization },
      assistantRoleSummary: { title: 'Coordinator of Docs' },
    })!;
    const render = mounted.type as (
      props: typeof mounted.props,
    ) => ReactElement<{ children: ReactElement<ChoicesProps> }>;
    const rows = (render(mounted.props).props.children.props.header!.props as { children: ReactNode[] }).children
      .flat()
      .filter((r) => r && typeof r === 'object' && 'props' in r) as ReactElement<{
      label?: string;
      value?: string;
      onPress?: () => void;
    }>[];
    const labels = rows.map((row) => row.props.label);
    expect(labels).toEqual(
      expect.arrayContaining(['Coordinator of Docs', 'Organization chart & decision controls', 'Tuck · Organization']),
    );
    expect(useAssistantWake).toHaveBeenCalledWith(expect.any(Function), props.sessionId, undefined);
    const wake = rows.find((row) => row.props.label === 'Wake period');
    expect(wake?.props.value).toBe('2 hours · Session override');
    expect(wake?.props.onPress).toBeTypeOf('function');
    expect(rows.find((row) => row.props.label === 'Coordinator of Docs')?.props.onPress).toBeUndefined();
    rows.find((row) => row.props.label === 'Organization chart & decision controls')?.props.onPress?.();
    expect(orgChart).toHaveBeenCalledOnce();
    expect(props.onOpenChange).toHaveBeenCalledWith(false);
    rows.find((row) => row.props.label === 'Tuck · Organization')?.props.onPress?.();
    expect(profileOrganization).toHaveBeenCalledOnce();
  });

  it('does not subscribe while closed and keeps Context/Cost read-only', () => {
    expect(SessionOptionsSheet({ ...props, open: false })).toBeNull();
    expect(useStore).not.toHaveBeenCalled();
    const row = SessionOptionRow({ label: 'Context', value: '61%' });
    expect(row.type).toBe('View');
    expect(row.props.onPress).toBeUndefined();
    expect(SessionOptionRow({ label: 'Cost', value: '$62.21' }).type).toBe('View');
  });

  it('resets choice-list position without rekeying its modal owner', () => {
    const menu = SessionChoicesView({ title: 'Session options' });
    const model = SessionChoicesView({ title: 'Model' });
    expect(menu.type).toBe(model.type);
    expect(menu.key).toBeNull();
    expect(model.key).toBeNull();
    expect(menu.props.listKey).toBe('Session options');
    expect(model.props.listKey).toBe('Model');
  });
  it('keeps the modal owner through menu, Profile and back without closing', () => {
    sessionStoreFor(props.sessionId).setState((state) => ({ ...state, statuses: { 'po-profile': '' } }));
    const menu = options();
    const rows = (menu.header!.props as { children: ReactNode[] }).children;
    const axes = rows[2] as ReactElement<{ onPress: () => void }>[];
    axes[0]!.props.onPress();
    const profile = options();
    expect(profile.title).toBe('Profile');
    const menuList = SessionChoicesView(menu);
    const profileList = SessionChoicesView(profile);
    profile.onBack!();
    const backList = SessionChoicesView(options());
    expect(profileList.type).toBe(menuList.type);
    expect(backList.type).toBe(menuList.type);
    expect([menuList.key, profileList.key, backList.key]).toEqual([null, null, null]);
    expect(options().title).toBe('Session options');
    expect(props.onOpenChange).not.toHaveBeenCalled();
    expect(loadSessionProfiles).not.toHaveBeenCalled();
  });

  it('filters provider/id locally, selects the actual model and closes, or stays on options while offline', () => {
    hooks.values = ['model', ' ANTHROPIC ', undefined];
    const view = options();
    hooks.effects[0]!();
    expect(loadModelChoices).toHaveBeenCalledWith(props.sessionId, nativeApiTransport);
    expect(view.choices?.map((choice) => choice.key)).toEqual(['anthropic/claude-test']);
    view.onPick!('anthropic/claude-test');
    expect(selectModel).toHaveBeenCalledWith('anthropic', 'claude-test', props.sessionId);
    // A sent pick closes straight away, never through the cancelling close.
    expect(props.onOpenChange).toHaveBeenCalledWith(false);
    expect(cancelDialog).not.toHaveBeenCalled();
    vi.mocked(props.onOpenChange).mockClear();
    hooks.connected = false;
    options().onPick!('anthropic/claude-test');
    expect(selectModel).toHaveBeenCalledOnce();
    expect(props.onOpenChange).not.toHaveBeenCalled();
    expect(options().title).toBe('Session options');
    expect(hooks.values[1]).toBe('');
    hooks.connected = true;
    // The display name is searched too, as in the cockpit picker.
    hooks.values = ['model', 'not searched', undefined];
    expect(options().choices?.map((choice) => choice.key)).toEqual(['openai/gpt-test']);
    hooks.values = ['model', 'no such model', undefined];
    expect(options().choices).toEqual([]);
    expect(options().empty).toBeDefined();
  });

  it('lists pinned models first and marks them, without offering a pin the session does not', () => {
    sessionStoreFor(props.sessionId).setState((state) => ({
      ...state,
      pinnedModels: ['anthropic/claude-test', 'gone/not-connected'],
      tierModels: ['anthropic/claude-test', 'openai/gpt-test'],
    }));
    hooks.values = ['model', '', undefined];
    const choices = options().choices ?? [];
    expect(choices.map((choice) => choice.key)).toEqual(['anthropic/claude-test', 'openai/gpt-test']);
    expect(choices.map((choice) => choice.hint)).toEqual(['anthropic · pinned', 'openai']);
  });

  it('shows and searches shared display names while selecting host-qualified identities', () => {
    const provider = 'shared-studio-openai';
    sessionStoreFor(props.sessionId).setState((state) => ({
      ...state,
      models: [{ provider, id: 'gpt-test', name: 'Studio · OpenAI · GPT Test', reasoning: false }],
    }));
    hooks.values = ['model', 'Studio', undefined];
    const view = options();
    expect(view.choices?.map((choice) => ({ key: choice.key, label: choice.label, hint: choice.hint }))).toEqual([
      { key: `${provider}/gpt-test`, label: 'Studio · OpenAI · GPT Test', hint: undefined },
    ]);
    view.onPick!(`${provider}/gpt-test`);
    expect(selectModel).toHaveBeenCalledWith(provider, 'gpt-test', props.sessionId);
  });

  it('retains claimed axis answers, domains apply payloads, cancellation and mode commands', () => {
    const store = sessionStoreFor(props.sessionId);
    store.setState((state) => ({
      ...state,
      dialog: {
        id: 'domains-dialog',
        method: 'select',
        title: 'Domains',
        message: '',
        options: ['[x] development', '[ ] testing'],
        placeholder: '',
        prefill: '',
      },
    }));
    menuStore.setState((state) => ({ ...state, claimed: { dialogId: 'domains-dialog', menu: 'domains' } }));
    hooks.values = [{ axis: 'domains', command: 'domains', multi: true }, '', undefined];
    let view = options();
    expect(view.choices?.map((choice) => choice.on)).toEqual([true, false]);
    view.onPick!('testing');
    view = options();
    (view.footer!.props as { onPress: () => void }).onPress();
    expect(answerDialogValue).toHaveBeenCalledWith(
      'domains-dialog',
      JSON.stringify({ kind: 'po-domains-selection', version: 1, domains: ['development', 'testing'] }),
      props.sessionId,
    );
    hooks.values = [{ axis: 'domains', command: 'domains', multi: true }, '', undefined];
    options().onBack!();
    expect(cancelDialog).toHaveBeenCalledWith('domains-dialog', props.sessionId);
    hooks.values = ['menu', '', undefined];
    sessionStoreFor(props.sessionId).setState((state) => ({ ...state, statuses: { 'po-voice': '' } }));
    const voice = overview();
    expect(voice.modes.find((m) => m.key === 'voice-auto')).toMatchObject({ on: false, disabled: false });
    voice.onToggle('voice-auto');
    // The shared toggle posts the catalog action over the host transport, or falls back to /mode.
    expect(toggleMode).toHaveBeenCalledWith('voice-auto', props.sessionId, nativeApiTransport);
    expect(runCommand).not.toHaveBeenCalledWith('/mode voice', props.sessionId);
    expect(options().title).toBe('Session options');
  });

  it('preserves thinking commands and gives every choice to the only sheet list', () => {
    hooks.values = ['thinking', '', undefined];
    const view = options();
    view.onPick!('high');
    expect(selectThinkingLevel).toHaveBeenCalledWith('high', props.sessionId);
    expect(props.onOpenChange).toHaveBeenCalledWith(false);
    const choices = Array.from({ length: 80 }, (_, index) => ({ key: String(index), label: String(index), on: false }));
    const pick = vi.fn();
    const list = SessionChoicesView({ title: 'Model', choices, onPick: pick });
    expect(list.type).toBe('SheetList');
    expect(list.props.data).toBe(choices);
    expect(list.props.keyExtractor(choices[79])).toBe('79');
    const last = list.props.renderItem({ item: choices[79], index: 79 });
    last.props.onPress();
    expect(pick).toHaveBeenCalledWith('79');
  });
});

describe('Profile API choices', () => {
  const catalog = {
    profiles: [{ name: 'work-profile', sourceId: 'unsendbox', identity: { name: 'Work identity', role: 'Builder' } }],
    readiness: 'ready' as const,
  };
  const enter = (current: string | undefined = '') => {
    const statuses: Record<string, string> = current === undefined ? {} : { 'po-profile': current };
    sessionStoreFor(props.sessionId).setState((state) => ({ ...state, statuses }));
    hooks.values = ['profile', '', undefined];
    return options();
  };
  const footerChildren = () => (options().footer?.props as { children: ReactNode[] } | undefined)?.children ?? [];
  const footerText = (text: string) =>
    footerChildren().some(
      (child) =>
        typeof child === 'object' &&
        child &&
        'props' in child &&
        (child as ReactElement<{ children?: ReactNode }>).props.children === text,
    );
  const retry = () => {
    const button = footerChildren().find(
      (child) => typeof child === 'object' && child && 'type' in child && child.type === 'Button',
    );
    (button as ReactElement<{ onPress: () => void }>).props.onPress();
    options();
    hooks.effect!();
  };

  it('loads without claiming a dialog and checks profile slugs rather than display names', async () => {
    vi.mocked(loadSessionProfiles).mockResolvedValue({ kind: 'ok', catalog });
    sessionStoreFor(props.sessionId).setState((state) => ({ ...state, statuses: { 'po-profile': 'work-profile' } }));
    const menu = options();
    const rows = (menu.header!.props as { children: ReactNode[] }).children;
    const axes = rows[2] as ReactElement<{ onPress: () => void }>[];
    axes[0]!.props.onPress();
    let view = options();
    expect(view.title).toBe('Profile');
    expect(view.choices).toEqual([]);
    expect(view.header).toBeDefined();
    expect(view.footer).toBeUndefined();
    hooks.effect!();
    expect(loadSessionProfiles).toHaveBeenCalledWith(props.sessionId, expect.any(AbortSignal));
    expect(runCommand).not.toHaveBeenCalled();
    expect(setPendingMenu).not.toHaveBeenCalled();
    await Promise.resolve();
    view = options();
    expect(view.choices).toMatchObject([
      { key: '', label: 'None', on: false },
      { key: 'work-profile', label: 'Work identity', on: true },
    ]);
    expect(profileChoices).toHaveBeenLastCalledWith(catalog, 'work-profile');
  });

  it('retains partial rows during Retry and shows neutral unavailability copy', async () => {
    vi.mocked(loadSessionProfiles)
      .mockResolvedValueOnce({ kind: 'ok', catalog: { ...catalog, readiness: 'unavailable' } })
      .mockResolvedValueOnce({ kind: 'ok', catalog });
    enter();
    hooks.effect!();
    await Promise.resolve();
    expect(options().choices).toHaveLength(2);
    expect(footerText('Some profiles are unavailable.')).toBe(true);
    retry();
    expect(options().choices).toHaveLength(2);
    expect(loadSessionProfiles).toHaveBeenCalledTimes(2);
    await Promise.resolve();
    expect(footerChildren().filter(Boolean)).toEqual([]);
  });

  it('shows None and Retry on a non-gate load error without claiming recovery', async () => {
    vi.mocked(loadSessionProfiles).mockResolvedValue({ kind: 'error', message: 'Profiles unavailable' });
    expect(enter().choices).toEqual([]);
    hooks.effect!();
    await Promise.resolve();
    expect(options().choices).toMatchObject([{ key: '', label: 'None' }]);
    expect(footerText('Profiles unavailable')).toBe(true);
    expect(runCommand).not.toHaveBeenCalled();
  });

  it.each(['work-profile', ''])('sends %s once and closes only after application', async (key) => {
    vi.mocked(loadSessionProfiles).mockResolvedValue({ kind: 'ok', catalog });
    let complete!: (result: { kind: 'ok'; profile: string | null }) => void;
    vi.mocked(selectSessionProfile).mockImplementation(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    enter();
    hooks.effect!();
    await Promise.resolve();
    sessionStoreFor(props.sessionId).setState((state) => ({ ...state, streaming: true }));
    const view = options();
    view.onPick!(key);
    view.onPick!(key);
    expect(selectSessionProfile).toHaveBeenCalledTimes(1);
    expect(selectSessionProfile).toHaveBeenCalledWith(props.sessionId, key || null, expect.any(AbortSignal));
    expect(options().choices?.every((choice) => choice.disabled)).toBe(true);
    expect((footerChildren()[0] as ReactElement<{ label: string }>).props.label).toBe('Applies after the current step');
    expect(footerText('Applies after the current step')).toBe(true);
    expect(props.onOpenChange).not.toHaveBeenCalled();
    complete({ kind: 'ok', profile: key || null });
    await Promise.resolve();
    expect(props.onOpenChange).toHaveBeenCalledWith(false);
  });

  it('keeps a failed write on the page with no automatic replay', async () => {
    vi.mocked(loadSessionProfiles).mockResolvedValue({ kind: 'ok', catalog });
    vi.mocked(selectSessionProfile).mockResolvedValue({ kind: 'error', message: 'Profile integration unavailable' });
    enter();
    hooks.effect!();
    await Promise.resolve();
    options().onPick!('work-profile');
    await Promise.resolve();
    expect(options().choices?.every((choice) => !choice.disabled)).toBe(true);
    expect(props.onOpenChange).not.toHaveBeenCalled();
    expect(runCommand).not.toHaveBeenCalled();
    expect(selectSessionProfile).toHaveBeenCalledOnce();
    expect(footerText('Profile integration unavailable')).toBe(true);
  });

  it.each(['load', 'apply'])('uses the existing recovery dialog only on a gate response from %s', async (path) => {
    vi.mocked(loadSessionProfiles).mockResolvedValue(path === 'load' ? { kind: 'recover' } : { kind: 'ok', catalog });
    vi.mocked(selectSessionProfile).mockResolvedValue({ kind: 'recover' });
    enter();
    hooks.effect!();
    await Promise.resolve();
    if (path === 'apply') {
      options().onPick!('work-profile');
      await Promise.resolve();
    }
    expect(setPendingMenu).toHaveBeenCalledWith('profile');
    expect(runCommand).toHaveBeenCalledWith('/profile', props.sessionId);
    expect(hooks.values[0]).toMatchObject({ axis: 'profile', command: 'profile', multi: false });
  });

  it('aborts and ignores a late load when leaving Profile', async () => {
    let complete!: (result: { kind: 'ok'; catalog: typeof catalog }) => void;
    vi.mocked(loadSessionProfiles).mockImplementation(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    enter();
    const dispose = hooks.effect!();
    const signal = vi.mocked(loadSessionProfiles).mock.calls[0]![1];
    options().onBack!();
    expect(signal.aborted).toBe(true);
    if (dispose) dispose();
    const snapshot = [...hooks.values];
    complete({ kind: 'ok', catalog });
    await Promise.resolve();
    expect(hooks.values).toEqual(snapshot);
    expect(props.onOpenChange).not.toHaveBeenCalled();
  });
});

describe('Profile request disposal', () => {
  it('ignores a late applied write after session-page disposal without replaying it', async () => {
    hooks.values = ['profile', '', undefined];
    options();
    const dispose = hooks.effect!();
    await Promise.resolve();
    let complete!: (value: { kind: 'ok'; profile: null }) => void;
    vi.mocked(selectSessionProfile).mockImplementation(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    options().onPick!('');
    const signal = vi.mocked(selectSessionProfile).mock.calls[0]![2];
    if (dispose) dispose();
    expect(signal.aborted).toBe(true);
    const snapshot = [...hooks.values];
    complete({ kind: 'ok', profile: null });
    await Promise.resolve();
    expect(hooks.values).toEqual(snapshot);
    expect(props.onOpenChange).not.toHaveBeenCalled();
    expect(selectSessionProfile).toHaveBeenCalledOnce();
    expect(runCommand).not.toHaveBeenCalled();
  });

  it('does not infer a None checkmark from a missing status', async () => {
    hooks.values = ['profile', '', undefined];
    options();
    hooks.effect!();
    await Promise.resolve();
    expect(options().choices).toMatchObject([{ key: '', on: false }]);
    expect(profileChoices).toHaveBeenLastCalledWith({ profiles: [], readiness: 'ready' }, undefined);
  });
});

describe('resume conversations', () => {
  it('loads newest first, resumes through the real command contract and reports opening failure', async () => {
    vi.mocked(listHistory).mockResolvedValue({ sessions: [thread('old', '2026-01-01'), thread('new', '2026-02-01')] });
    vi.mocked(resumeThread).mockResolvedValue({ sessionId: 'resumed' });
    const onResumed = vi.fn().mockResolvedValue('Could not open the resumed session');
    const props = { source: { workspaceId: 'workspace' }, onClose: vi.fn(), onResumed };
    expect(resume(props).threads).toBeNull();
    hooks.effect!();
    await Promise.resolve();
    const view = resume(props);
    expect(view.threads?.map((item) => item.id)).toEqual(['new', 'old']);
    view.onResume('new');
    expect(resume(props).busy).toBe('new');
    await vi.waitFor(() => expect(onResumed).toHaveBeenCalledWith('resumed'));
    expect(resumeThread).toHaveBeenCalledWith(props.source, 'new');
    expect(resume(props).error).toBe('Could not open the resumed session');
    expect(resume(props).busy).toBeNull();
  });

  it('ignores disposed history, reports server errors without fabricating success, and disables busy rows', async () => {
    vi.mocked(listHistory).mockResolvedValue({ error: 'History unavailable' });
    const props = { source: { sessionId: 'session' }, onClose: vi.fn(), onResumed: vi.fn() };
    resume(props);
    const dispose = hooks.effect!();
    if (dispose) dispose();
    await Promise.resolve();
    expect(resume(props).error).toBe('');
    hooks.effect!();
    await Promise.resolve();
    expect(resume(props).error).toBe('History unavailable');
    vi.mocked(resumeThread).mockResolvedValue({ error: 'Resume failed' });
    resume(props).onResume('thread');
    await vi.waitFor(() => expect(resume(props).error).toBe('Resume failed'));
    expect(props.onResumed).not.toHaveBeenCalled();
    const threads = [thread('thread', '2026-01-01')];
    const list = ResumeSheetView({ threads, busy: 'thread', onResume: vi.fn() });
    expect(list.type).toBe('SheetList');
    expect(list.props.data).toBe(threads);
    expect(list.props.renderItem({ item: threads[0], index: 0 }).props.disabled).toBe(true);
    expect(ResumeSheetView({ threads: [], onResume: vi.fn() }).props.ListEmptyComponent).toBeTruthy();
  });
});

describe('Context face before the session reports', () => {
  const find = (node: unknown, type: string): ReactElement<Record<string, unknown>> | undefined => {
    if (Array.isArray(node)) {
      for (const child of node) {
        const found = find(child, type);
        if (found) return found;
      }
      return undefined;
    }
    if (!node || typeof node !== 'object' || !('props' in node)) return undefined;
    const element = node as ReactElement<{ children?: ReactNode }>;
    if (element.type === type) return element as ReactElement<Record<string, unknown>>;
    return find(element.props.children, type);
  };
  const header = (loading: boolean) => {
    hooks.cursor = 0;
    hooks.values = [];
    const list = ContextFaceView({ groups: [], total: null, idle: 0, sheet: true, loading }) as ReactElement<{
      ListHeaderComponent: ReactNode;
    }>;
    return list.props.ListHeaderComponent;
  };

  it('prefers the request total even when no group is priced', () => {
    const sessionId = 'context-face-request';
    const slotProps = { sessionId } as ComponentProps<typeof ContextFace>['slotProps'];
    const total = () => (ContextFace({ sessionId, slotProps }) as ReactElement<{ total: number | null }>).props.total;
    try {
      expect(total()).toBeNull();
      sessionStoreFor(sessionId).setState((state) => ({
        ...state,
        context: {
          version: 1,
          revision: 1,
          selection: { preset: 'test', domains: [] },
          groups: [],
          totalTokens: 0,
          inactiveTokens: 0,
          requestTokens: 7934,
          estimator: 'gpt-tokenizer',
        },
      }));
      expect(total()).toBe(7934);
    } finally {
      dropSessionStore(sessionId);
    }
  });

  it('shows loading rows until the session transcript is read, then the empty state', () => {
    const sessionId = 'context-face-loading';
    const face = () =>
      ContextFace({
        sessionId,
        slotProps: { sessionId } as ComponentProps<typeof ContextFace>['slotProps'],
      }) as ReactElement<{
        loading: boolean;
      }>;
    try {
      expect(face().props.loading).toBe(true);
      setSessionStreamed(sessionId, true);
      expect(face().props.loading).toBe(false);
    } finally {
      setSessionStreamed(sessionId, false);
      dropSessionStore(sessionId);
    }
    const loading = header(true);
    expect(find(loading, 'LoadingState')?.props.label).toBe('Loading context');
    expect(find(loading, 'EmptyState')).toBeUndefined();
    const empty = header(false);
    expect(find(empty, 'EmptyState')?.props.title).toBe('No composition yet');
    expect(find(empty, 'LoadingState')).toBeUndefined();
  });
});

it('translates resume accessibility copy without translating saved conversation content', () => {
  registerLocaleCatalog('zh-CN', { 'native.resume.thread': '继续 {name}' });
  setLocale('zh-CN');
  try {
    const item = { ...thread('thread', '2026-01-01'), name: 'User title' };
    const list = ResumeSheetView({ threads: [item], onResume: vi.fn() });
    const row = list.props.renderItem({ item, index: 0 });
    expect(row.props.accessibilityLabel).toBe('继续 User title');
    expect(row.props.children[0].props.children[0].props.children).toBe('User title');
  } finally {
    resetLocaleForTests();
  }
});

describe('ActivitySheet compatibility and load states', () => {
  it('passes through the optional transcript bridge without requiring older hosts to supply one', () => {
    const transcriptEntry = { subscribe: vi.fn(), isVisible: vi.fn(), focus: vi.fn() };
    expect(nativeSlotProps('session', {}, vi.fn()).transcriptEntry).toBeUndefined();
    expect(nativeSlotProps('session', {}, vi.fn(), undefined, { transcriptEntry }).transcriptEntry).toBe(
      transcriptEntry,
    );
  });

  const collectText = (node: ReactNode): string[] => {
    if (typeof node === 'string' || typeof node === 'number') return [String(node)];
    if (Array.isArray(node)) return node.flatMap(collectText);
    if (!node || typeof node !== 'object' || !('props' in node)) return [];
    const element = node as ReactElement<{
      children?: ReactNode;
      title?: ReactNode;
      description?: ReactNode;
      label?: ReactNode;
      message?: ReactNode;
      actionLabel?: ReactNode;
      action?: { label?: ReactNode };
      onError?: () => void;
    }>;
    if (element.type === ToolRendererBoundary) {
      const renderChild = element.props.children as unknown as (isFailed: boolean) => ReactNode;
      try {
        return collectText(renderChild(false));
      } catch {
        element.props.onError?.();
        return [];
      }
    }
    if (typeof element.type === 'function') {
      return collectText((element.type as (props: Record<string, unknown>) => ReactNode)(element.props));
    }
    return [
      ...collectText(element.props.title),
      ...collectText(element.props.description),
      ...collectText(element.props.label),
      ...collectText(element.props.message),
      ...collectText(element.props.actionLabel),
      ...collectText(element.props.action?.label),
      ...collectText(element.props.children),
    ];
  };

  it('keeps an unregistered approval ahead of Tasks with an extension retry', () => {
    const sessionId = 'late-approval';
    sessionStoreFor(sessionId).setState((state) => ({ ...state, statuses: { tasks: 'Plan trip' } }));
    try {
      hooks.cursor = 0;
      hooks.values = [{ [sessionId]: 'activity' }];
      const text = collectText(
        ActivitySheet({
          sessionId,
          open: true,
          onOpenChange: vi.fn(),
          slotProps: nativeSlotProps(sessionId, {}, vi.fn()),
          load: { loading: false },
          onRetry: vi.fn(),
        }),
      );
      expect(text.filter((value) => ['1', 'Approval', 'Retry', 'Plan trip'].includes(value))).toEqual([
        '1',
        'Approval',
        'Retry',
        'Plan trip',
      ]);
    } finally {
      sessionStoreFor(sessionId).setState((state) => ({ ...state, statuses: {} }));
    }
  });

  it('moves actionable questions and approvals ahead of Tasks without opening a detail', () => {
    const sessionId = 'attention-order';
    sessionStoreFor(sessionId).setState((state) => ({
      ...state,
      statuses: { tasks: 'Plan trip', feedback: 'Choose city', approval: 'Confirm email' },
    }));
    try {
      hooks.cursor = 0;
      hooks.values = [{ [sessionId]: 'activity' }];
      const text = collectText(
        ActivitySheet({
          sessionId,
          open: true,
          onOpenChange: vi.fn(),
          slotProps: nativeSlotProps(sessionId, {}, vi.fn()),
        }),
      );
      expect(text).toContain('2');
      expect(text.filter((value) => ['Plan trip', 'Choose city', 'Confirm email'].includes(value))).toEqual([
        'Choose city',
        'Confirm email',
        'Plan trip',
      ]);
    } finally {
      dropSessionStore(sessionId);
    }
  });

  it('keeps sibling Activity cards visible alongside directional compatibility notices without showing Retry', () => {
    const sessionId = 'activity-compat-test';
    sessionStoreFor(sessionId).setState((state) => ({ ...state, statuses: { workflows: 'Running build' } }));
    const onRetry = vi.fn();
    try {
      hooks.cursor = 0;
      hooks.values = [{ [sessionId]: 'activity' }];
      const sheet = ActivitySheet({
        sessionId,
        open: true,
        onOpenChange: vi.fn(),
        slotProps: nativeSlotProps(sessionId, {}, vi.fn()),
        onRetry,
        load: {
          loading: false,
          compatibility: [
            {
              pluginId: 'legacy-plugin',
              module: '@agimon-ai/po-core/native',
              export: 'NATIVE_HOST_API_VERSION',
              reason: 'plugin-too-old',
              requiredRange: '>=1.0.0 <2.0.0',
              hostVersion: '2.0.0',
            },
          ],
        },
      });
      const text = collectText(sheet).join('\n');
      expect(text).toContain('Update legacy-plugin on your computer to use with this version of Po.');
      expect(text).toContain('Workflows');
      expect(text).toContain('Running build');
      expect(text).not.toContain('Activity failed to load');
      expect(text).not.toContain('Retry');
    } finally {
      dropSessionStore(sessionId);
    }
  });

  it('shows a settled unavailable notice with Retry on transient load error and loading state while active', () => {
    const sessionId = 'activity-error-test';
    const base = {
      sessionId,
      open: true,
      onOpenChange: vi.fn(),
      slotProps: nativeSlotProps(sessionId, {}, vi.fn()),
      onRetry: vi.fn(),
    };
    hooks.cursor = 0;
    hooks.values = [{ [sessionId]: 'activity' }];
    const failedText = collectText(
      ActivitySheet({ ...base, load: { loading: false, error: 'Temporarily unavailable' } }),
    ).join('\n');
    expect(failedText).toContain('Activity failed to load');
    expect(failedText).toContain('Try again');

    hooks.cursor = 0;
    hooks.values = [{ [sessionId]: 'activity' }];
    const loadingText = collectText(ActivitySheet({ ...base, load: { loading: true } })).join('\n');
    expect(loadingText).toContain('Loading activity');
  });

  it('keeps renderable bare fills visible alongside inline error and refreshing states without empty-state takeover', () => {
    const sessionId = 'activity-bare-fills-test';
    const base = {
      sessionId,
      open: true,
      onOpenChange: vi.fn(),
      slotProps: nativeSlotProps(sessionId, {}, vi.fn()),
      onRetry: vi.fn(),
    };
    resetWebPlugins();
    installWebPlugins([
      defineNativePlugin({
        id: 'voice-bare',
        fills: [
          { slot: HOST_SLOTS.activity, id: 'voice-row', component: () => 'Voice listening' as unknown as ReactElement },
        ],
      }),
    ]);
    try {
      hooks.cursor = 0;
      hooks.values = [{ [sessionId]: 'activity' }];
      const errorText = collectText(
        ActivitySheet({ ...base, load: { loading: false, error: 'Partial failure' } }),
      ).join('\n');
      expect(errorText).toContain('Activity failed to load');
      expect(errorText).toContain('Try again');
      expect(errorText).toContain('Voice listening');
      expect(errorText).not.toContain('Your session is still here.');
      expect(errorText).not.toContain('Nothing supervised yet');

      hooks.cursor = 0;
      hooks.values = [{ [sessionId]: 'activity' }];
      const refreshingText = collectText(ActivitySheet({ ...base, load: { loading: true } })).join('\n');
      expect(refreshingText).toContain('Refreshing activity...');
      expect(refreshingText).toContain('Voice listening');
      expect(refreshingText).not.toContain('Loading activity');
      expect(refreshingText).not.toContain('Nothing supervised yet');
    } finally {
      resetWebPlugins();
    }
  });

  it('shows Nothing supervised yet when idle for a null-rendering bare fill and inline strip on error', () => {
    const sessionId = 'activity-null-bare-fill-test';
    const base = {
      sessionId,
      open: true,
      onOpenChange: vi.fn(),
      slotProps: nativeSlotProps(sessionId, {}, vi.fn()),
      onRetry: vi.fn(),
    };
    resetWebPlugins();
    installWebPlugins([
      defineNativePlugin({
        id: 'voice-null',
        fills: [{ slot: HOST_SLOTS.activity, id: 'voice-hidden', component: () => null }],
      }),
    ]);
    try {
      hooks.cursor = 0;
      hooks.values = [{ [sessionId]: 'activity' }];
      const idleText = collectText(ActivitySheet({ ...base, load: { loading: false } })).join('\n');
      expect(idleText).toContain('Nothing supervised yet');

      hooks.cursor = 0;
      hooks.values = [{ [sessionId]: 'activity' }];
      const errorText = collectText(
        ActivitySheet({ ...base, load: { loading: false, error: 'Partial failure' } }),
      ).join('\n');
      expect(errorText).toContain('Activity failed to load');
      expect(errorText).toContain('Try again');
      expect(errorText).not.toContain('Your session is still here.');
      expect(errorText).not.toContain('Nothing supervised yet');
    } finally {
      resetWebPlugins();
    }
  });

  it('does not bypass full-sheet error or loading for non-renderable bare fills without a component', () => {
    const sessionId = 'activity-nonrenderable-fill-test';
    const base = {
      sessionId,
      open: true,
      onOpenChange: vi.fn(),
      slotProps: nativeSlotProps(sessionId, {}, vi.fn()),
      onRetry: vi.fn(),
    };
    resetWebPlugins();
    installWebPlugins([
      defineNativePlugin({
        id: 'meta-only',
        fills: [{ slot: HOST_SLOTS.activityPromo, id: 'placeholder', data: { label: 'promo' } }],
      }),
    ]);
    try {
      hooks.cursor = 0;
      hooks.values = [{ [sessionId]: 'activity' }];
      const errorText = collectText(
        ActivitySheet({ ...base, load: { loading: false, error: 'Temporarily unavailable' } }),
      ).join('\n');
      expect(errorText).toContain('Your session is still here.');

      hooks.cursor = 0;
      hooks.values = [{ [sessionId]: 'activity' }];
      const loadingText = collectText(ActivitySheet({ ...base, load: { loading: true } })).join('\n');
      expect(loadingText).toContain('Loading activity');
    } finally {
      resetWebPlugins();
    }
  });

  it('renders the inline section-unavailable fallback when the sole bare fill crashes', () => {
    const sessionId = 'activity-crashing-bare-fill-test';
    const base = {
      sessionId,
      open: true,
      onOpenChange: vi.fn(),
      slotProps: nativeSlotProps(sessionId, {}, vi.fn()),
      onRetry: vi.fn(),
    };
    resetWebPlugins();
    installWebPlugins([
      defineNativePlugin({
        id: 'crashing-bare',
        fills: [
          {
            slot: HOST_SLOTS.activity,
            id: 'boom',
            component: () => {
              throw new Error('render boom');
            },
          },
        ],
      }),
    ]);
    try {
      hooks.cursor = 0;
      hooks.values = [{ [sessionId]: 'activity' }];
      collectText(ActivitySheet({ ...base, load: { loading: false, error: 'Partial failure' } }));

      hooks.cursor = 0;
      const afterCrashText = collectText(
        ActivitySheet({ ...base, load: { loading: false, error: 'Partial failure' } }),
      ).join('\n');
      expect(afterCrashText).toContain('Could not display this section.');
      expect(afterCrashText).toContain('Activity failed to load');
    } finally {
      resetWebPlugins();
    }
  });

  it('keeps pendingFocus unconsumed when absent during load.error and opens when the target group is present', () => {
    const sessionId = 'activity-pending-focus-test';
    const openTransientTab = vi.fn();
    const slotProps = { ...nativeSlotProps(sessionId, {}, vi.fn()), openTransientTab };
    resetWebPlugins();
    try {
      setPendingNoticeFocus({ sessionId, destination: 'tasks' });
      hooks.cursor = 0;
      hooks.values = [{ [sessionId]: 'activity' }];
      hooks.effects = [];
      collectText(
        ActivitySheet({
          sessionId,
          open: true,
          onOpenChange: vi.fn(),
          slotProps,
          load: { loading: false, error: 'Partial failure' },
        }),
      );
      for (const effect of hooks.effects) effect();
      expect(peekPendingNoticeFocus(sessionId)?.destination).toBe('tasks');
      expect(openTransientTab).not.toHaveBeenCalled();

      const tab = { id: 'tasks', label: 'Tasks', panel: () => null };
      installWebPlugins([
        defineNativePlugin({
          id: 'task',
          activityGroups: [
            {
              name: 'tasks',
              keys: 't l',
              transientTab: () => tab,
              visibility: { subscribe: () => () => {}, isVisible: () => false },
            },
          ],
        }),
      ]);
      hooks.cursor = 0;
      hooks.effects = [];
      collectText(
        ActivitySheet({
          sessionId,
          open: true,
          onOpenChange: vi.fn(),
          slotProps,
          load: { loading: false, error: 'Partial failure' },
        }),
      );
      for (const effect of hooks.effects) effect();
      expect(peekPendingNoticeFocus(sessionId)).toBeNull();
      expect(openTransientTab).toHaveBeenCalledWith(tab);
    } finally {
      resetWebPlugins();
      clearPendingNoticeFocus(sessionId);
    }
  });

  it('resolves group-declared noticeRefKinds via resolveTransientTab after loading and late registration, leaving approval/feedback untouched', async () => {
    const sessionId = 'activity-notice-ref-kind-test';
    const openTransientTab = vi.fn();
    const liveStatus = {
      authorization: 'interactive' as const,
      connection: 'connected' as const,
      freshness: 'live' as const,
      authGeneration: 'gen-1',
    };
    const slotProps = {
      ...nativeSlotProps(sessionId, {}, vi.fn()),
      openTransientTab,
      ownerLiveStatus: liveStatus,
      resolveSessionLiveStatus: () => liveStatus,
    };
    resetWebPlugins();
    try {
      // 1. Approval and feedback pending focus are left untouched by ActivitySheet.
      for (const kind of ['approval', 'feedback'] as const) {
        setPendingNoticeFocus({ sessionId, ref: { kind, id: `${kind}-1` } });
        hooks.cursor = 0;
        hooks.values = [{ [sessionId]: 'activity' }];
        hooks.effects = [];
        collectText(
          ActivitySheet({
            sessionId,
            open: true,
            onOpenChange: vi.fn(),
            slotProps,
            load: { loading: false },
          }),
        );
        for (const effect of hooks.effects) effect();
        expect(peekPendingNoticeFocus(sessionId)).toMatchObject({ ref: { kind, id: `${kind}-1` } });
        expect(openTransientTab).not.toHaveBeenCalled();
      }

      // 2. Review ref arrives while loading (sheet closed, as on a native push tap).
      setPendingNoticeFocus({ sessionId, ref: { kind: 'review', id: 'esc-99' } });
      hooks.cursor = 0;
      hooks.values = [{ [sessionId]: 'activity' }];
      hooks.effects = [];
      const loadingText = collectText(
        ActivitySheet({
          sessionId,
          open: false,
          onOpenChange: vi.fn(),
          slotProps,
          load: { loading: true },
        }),
      ).join('\n');
      for (const effect of hooks.effects) effect();
      expect(loadingText).not.toContain('This section is no longer available');
      expect(peekPendingNoticeFocus(sessionId)).toMatchObject({ ref: { kind: 'review', id: 'esc-99' } });
      expect(openTransientTab).not.toHaveBeenCalled();

      // 3. Loading finishes before the review group registers late: still kept, no unavailable notice.
      hooks.cursor = 0;
      hooks.effects = [];
      const beforeRegText = collectText(
        ActivitySheet({
          sessionId,
          open: true,
          onOpenChange: vi.fn(),
          slotProps,
          load: { loading: false },
        }),
      ).join('\n');
      for (const effect of hooks.effects) effect();
      expect(beforeRegText).not.toContain('This section is no longer available');
      expect(peekPendingNoticeFocus(sessionId)).toMatchObject({ ref: { kind: 'review', id: 'esc-99' } });
      expect(openTransientTab).not.toHaveBeenCalled();

      // 4. Late registration of the review group resolves the tab with focus ref.id even while sheet is closed.
      const reviewTab = { id: 'review-tab', label: 'Review', panel: () => null };
      const resolveTransientTab = vi.fn(async () => ({ status: 'resolved' as const, tab: reviewTab }));
      installWebPlugins([
        defineNativePlugin({
          id: 'po-review',
          activityGroups: [
            {
              name: 'review',
              keys: 'r',
              noticeRefKinds: ['review'],
              resolveTransientTab,
            },
          ],
        }),
      ]);
      hooks.cursor = 0;
      hooks.effects = [];
      collectText(
        ActivitySheet({
          sessionId,
          open: false,
          onOpenChange: vi.fn(),
          slotProps,
          load: { loading: false },
        }),
      );
      for (const effect of hooks.effects) effect();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(peekPendingNoticeFocus(sessionId)).toBeNull();
      expect(resolveTransientTab).toHaveBeenCalledWith(
        {
          version: 1,
          groupId: 'review',
          descriptor: { v: 1, kind: 'review', params: { focus: 'esc-99' } },
        },
        expect.objectContaining({ sessionId }),
      );
      expect(openTransientTab).toHaveBeenCalledWith(reviewTab);
    } finally {
      resetWebPlugins();
      clearPendingNoticeFocus(sessionId);
    }
  });
});

describe('negotiated session settings', () => {
  const sessionId = props.sessionId;
  const client = {
    enabled: true,
    connected: true,
    pending: {},
    errors: {},
    intents: {},
    options: {
      domains: {
        loading: false,
        items: [
          { id: 'dev', label: 'Development' },
          { id: 'docs', label: 'Documents' },
        ],
      },
      profile: { loading: false, items: [{ id: 'support', label: 'Customer support' }] },
    },
  };
  beforeEach(() => {
    sessionStoreFor(sessionId).setState((state) => ({
      ...state,
      settingClient: client,
      statuses: { 'po-profile': 'support', 'po-domain': 'dev' },
    }));
  });
  it('keeps the model page through admission and follows the target, including Codex eligibility', () => {
    hooks.values = ['model', ''];
    options().onPick!('anthropic/claude-test');
    expect(selectModel).toHaveBeenCalledWith('anthropic', 'claude-test', sessionId);
    sessionStoreFor(sessionId).setState((state) => ({
      ...state,
      pinnedModels: [],
      tierModels: [],
      streaming: true,
      settingClient: {
        ...client,
        capabilities: { model: 'anthropic/claude-test', fast: false, levels: ['off', 'high'] },
      },
      settingsSwitch: {
        id: 'pending',
        phase: 'waiting',
        retryable: false,
        from: {},
        to: { model: ['anthropic/claude-test'] },
      },
    }));
    const page = options();
    hooks.effects[0]!();
    expect(options().title).toBe('Model');
    expect(page.status).toBe('Applies after the current step');
    expect(page.choices?.map((item) => item.key)).toEqual(['toggle-other-models']);
    page.onPick!('toggle-other-models');
    expect(options().choices?.find((item) => item.on)?.key).toBe('anthropic/claude-test');
    const extras = (page.header!.props as { children: ReactElement[] }).children[1]!;
    expect(extras.props).toMatchObject({ value: 'Works only with Codex models', onPress: undefined });
    options().onPick!('openai/gpt-test');
    expect(selectModel).toHaveBeenCalledTimes(2);
    expect(props.onOpenChange).not.toHaveBeenCalled();
    hooks.values = ['thinking', ''];
    options().onPick!('high');
    expect(selectThinkingLevel).toHaveBeenCalledWith('high', sessionId);
    expect(props.onOpenChange).not.toHaveBeenCalled();
  });
  it('uses canonical ids and the latest target for full domain sets, including clearing the last item', () => {
    hooks.values = [{ axis: 'domains', multi: true, command: 'domains' }, ''];
    const page = options();
    expect(page.choices?.map((choice) => choice.on)).toEqual([true, false]);
    page.onPick!('dev');
    expect(pickSetting).toHaveBeenCalledWith(sessionId, 'domains', [], nativeApiTransport);
    sessionStoreFor(sessionId).setState((state) => ({
      ...state,
      settingsSwitch: {
        id: 'pending',
        phase: 'waiting',
        retryable: false,
        from: { domains: ['dev'] },
        to: { domains: [] },
      },
    }));
    page.onPick!('docs');
    expect(pickSetting).toHaveBeenLastCalledWith(sessionId, 'domains', ['docs'], nativeApiTransport);
    expect(runCommand).not.toHaveBeenCalled();
  });
  it.each(['cloud', 'unavailable'] as const)(
    'blocks profile selection and recovery when authority is %s',
    (handoff) => {
      hooks.values = ['profile', ''];
      sessionStoreFor(sessionId).setState((state) => ({
        ...state,
        settingsSwitch: { id: 'failed', phase: 'failed', from: {}, to: { profile: [] }, retryable: true, held: true },
      }));
      const page = options(handoff);
      expect(page.choices).toEqual([]);
      expect(page.onPick).toBeUndefined();
      expect(page.notice?.props).toMatchObject({ onRetry: undefined });
      expect(loadSettingOptions).not.toHaveBeenCalled();
    },
  );
  it('opens profile from cache and sends repeated picks without a sheet-owned request', () => {
    hooks.values = ['profile', ''];
    const page = options();
    hooks.effects[1]!();
    expect(loadSettingOptions).toHaveBeenCalledWith(sessionId, 'profile', nativeApiTransport);
    expect(page.choices).toContainEqual(expect.objectContaining({ label: 'Customer support', on: true }));
    page.onPick!('');
    page.onPick!('support');
    expect(pickSetting).toHaveBeenNthCalledWith(1, sessionId, 'profile', [], nativeApiTransport);
    expect(pickSetting).toHaveBeenNthCalledWith(2, sessionId, 'profile', ['support'], nativeApiTransport);
    expect(selectSessionProfile).not.toHaveBeenCalled();
    expect(props.onOpenChange).not.toHaveBeenCalled();
  });
  it('shows Voice startup progress and sends Stop on the first tap while activating', () => {
    hooks.values = ['menu', ''];
    const id = 'voice-auto';
    sessionStoreFor(sessionId).setState((state) => ({
      ...state,
      modes: {
        version: 1,
        revision: 1,
        modes: [
          {
            id,
            label: 'Voice',
            description: '',
            condition: '',
            order: 1,
            activation: 'activating',
            actions: [{ id: 'deactivate', label: 'Stop', description: '', enabled: true, needsInput: false }],
          },
        ],
      },
    }));
    const page = overview();
    expect(page.modes.find((item) => item.key === id)).toMatchObject({ on: true, disabled: false, hint: 'activating' });
    page.onToggle(id);
    expect(pickMode).toHaveBeenCalledWith(sessionId, id, false, false, nativeApiTransport);
  });
  it('uses the optimistic mode value for a second tap and never checks an unanswered mode', () => {
    hooks.values = ['menu', ''];
    const record = (id: string, needsInput: boolean) => ({
      id,
      label: id,
      description: '',
      condition: '',
      order: 1,
      activation: 'inactive' as const,
      actions: [{ id: 'activate', label: 'Enable', description: '', enabled: true, needsInput }],
    });
    sessionStoreFor(sessionId).setState((state) => ({
      ...state,
      modes: { version: 1, revision: 1, modes: [record('plan', false), record('ask', true)] },
      settingClient: {
        ...client,
        pending: { 'mode:ask': 'Waiting for your answer' },
        intents: { 'mode:plan': { requestId: 'mine', state: 'sending', axisRevision: 0, values: ['plan'] } },
      },
    }));
    const page = overview();
    expect(page.modes.find((item) => item.key === 'plan')?.on).toBe(true);
    expect(page.modes.find((item) => item.key === 'ask')).toMatchObject({
      on: false,
      hint: 'Waiting for your answer',
    });
    page.onToggle('plan');
    expect(pickMode).toHaveBeenCalledWith(sessionId, 'plan', false, false, nativeApiTransport);
  });
  it('keeps a mode question in the sheet, returns to the menu after it, and cancels a later one on Back', () => {
    hooks.values = ['menu', ''];
    const record = {
      id: 'plan',
      label: 'Plan',
      description: '',
      condition: '',
      order: 1,
      activation: 'inactive' as const,
      actions: [{ id: 'activate', label: 'Activate', description: '', enabled: true, needsInput: true }],
    };
    const question = (id: string) => ({
      id,
      method: 'select' as const,
      title: 'Activate: Flavor',
      message: '',
      options: ['Normal', 'Deep'],
      placeholder: '',
      prefill: '',
    });
    sessionStoreFor(sessionId).setState((state) => ({ ...state, modes: { version: 1, revision: 1, modes: [record] } }));
    overview().onToggle('plan');
    // Claimed before the command runs, so the flavor question cannot escape behind the sheet.
    expect(setPendingMenu).toHaveBeenCalledWith('mode');
    expect(pickMode).toHaveBeenCalledWith(sessionId, 'plan', true, true, nativeApiTransport);
    sessionStoreFor(sessionId).setState((state) => ({ ...state, dialog: question('flavor') }));
    menuStore.setState((state) => ({ ...state, claimed: { dialogId: 'flavor', menu: 'mode' } }));
    options();
    expect(hooks.values[0]).toEqual({ axis: 'mode', command: 'mode', multi: false });
    let view = options();
    expect(view.title).toBe('Plan');
    expect(view.choices?.map((choice) => choice.label)).toEqual(['Normal', 'Deep']);
    vi.mocked(setPendingMenu).mockClear();
    view.onPick!('Deep');
    expect(answerDialogValue).toHaveBeenCalledWith('flavor', 'Deep', sessionId);
    // A follow-up question from the same command is claimed too, and the sheet stays on the menu.
    expect(setPendingMenu).toHaveBeenCalledWith('mode');
    expect(props.onOpenChange).not.toHaveBeenCalled();
    expect(hooks.values[0]).toBe('menu');
    options();
    expect(hooks.values[0]).toBe('menu');
    sessionStoreFor(sessionId).setState((state) => ({ ...state, dialog: question('flavor-2') }));
    menuStore.setState((state) => ({ ...state, claimed: { dialogId: 'flavor-2', menu: 'mode' } }));
    options();
    options().onBack!();
    expect(cancelDialog).toHaveBeenCalledWith('flavor-2', sessionId);
    expect(hooks.values[0]).toBe('menu');
    menuStore.setState((state) => ({ ...state, claimed: null }));
  });
  it('keeps removed options visible but disabled after a failed refresh and checks the newest intent', () => {
    hooks.values = [{ axis: 'preset', multi: false, command: 'preset' }, ''];
    sessionStoreFor(sessionId).setState((state) => ({
      ...state,
      settingClient: {
        ...client,
        intents: { preset: { values: ['review'], requestId: 'r', state: 'sending', axisRevision: 0 } },
        options: {
          preset: {
            loading: false,
            error: 'failed',
            items: [
              { id: 'review', label: 'Review' },
              { id: 'gone', label: 'Previous', removed: true },
            ],
          },
        },
      },
    }));
    const page = options();
    expect(page.choices?.[0]).toMatchObject({ label: 'Review', on: true });
    expect(page.choices?.[1]).toMatchObject({ disabled: true, hint: 'No longer available' });
    expect(page.footer).toBeDefined();
    expect(page.title).toBe('Preset');
  });
  it('retains the open list through disconnect, blocks picks and recovery, then confirms without resending', () => {
    hooks.values = ['profile', ''];
    sessionStoreFor(sessionId).setState((state) => ({
      ...state,
      settingClient: { ...client, connected: false },
      settingsSwitch: { id: 'failed', phase: 'failed', from: {}, to: { profile: [] }, retryable: true, held: true },
    }));
    const page = options();
    expect(page.offline).toBe(true);
    const row = SessionChoicesView(page).props.renderItem({ item: page.choices![1], index: 1 });
    expect(row.props.accessibilityState).toEqual({ selected: true, disabled: true });
    row.props.onPress();
    expect(page.notice?.props).toMatchObject({ onRetry: undefined, onDismiss: undefined });
    sessionStoreFor(sessionId).setState((state) => ({
      ...state,
      settingClient: { ...client, pending: { profile: 'Confirming…' } },
    }));
    expect(options()).toMatchObject({ title: 'Profile', status: 'Confirming…' });
    expect(pickSetting).not.toHaveBeenCalled();
  });
});
