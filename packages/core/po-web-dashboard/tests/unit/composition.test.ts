import {
  defineSlot,
  defineWebPlugin,
  registerLocaleCatalog,
  resetLocaleForTests,
  setLocale,
} from '@agimon-ai/po-core/web';
import { AudioLinesIcon, HelpIcon, ListIcon, TargetIcon } from '@agimon-ai/po-web-components';
import { describe, expect, it, vi } from 'vitest';

import {
  activityGroups,
  bindFileLinkModes,
  fileLinkFor,
  fileTabForPath,
  isBackgroundBusy,
  resolveActivityDestination,
  subscribeActivitySources,
  resolveModes,
  selectionAxes,
} from '../../src/web/lib/composition';
import {
  installWebPlugins,
  installSessionWebPlugins,
  activateWebPluginSession,
  pluginDockFaces,
  pluginFileLinks,
  resetWebPlugins,
  setWebPluginHostPlatform,
  pluginSettingsSections,
  pluginActivityGroups,
} from '../../src/web/lib/pluginRegistry';
import { ansiSegments, emptySelection, parseSelection, stripAnsi } from '../../src/web/lib/statusLine';

// Captured from a live headless Po session, so the parser is tested
// against what Po really publishes rather than a guess at the format.
const LIVE_STATUS =
  '\u001B[38;2;81;175;239m[copilot]\u001B[39m\u001B[38;2;91;98;104m:\u001B[39m\u001B[38;2;156;160;164mdevelopment,testing\u001B[39m';
const PENDING_STATUS = '\u001B[38;2;236;190;123m[minimal]\u001B[39m\u001B[38;2;156;160;164mdevelopment\u001B[39m';
const WITH_PROFILE =
  '\u001B[38;2;152;190;101m*reviewer*\u001B[39m:\u001B[38;2;81;175;239m[copilot]\u001B[39m:\u001B[38;2;156;160;164mplatform\u001B[39m';

describe('ansi helpers', () => {
  it('splits runs and keeps the colour in force', () => {
    const segments = ansiSegments(LIVE_STATUS);
    expect(segments[0]).toEqual({ text: '[copilot]', rgb: [81, 175, 239] });
    expect(segments.at(-1)?.text).toBe('development,testing');
  });

  it('strips the escapes for display', () => {
    expect(stripAnsi(LIVE_STATUS)).toBe('[copilot]:development,testing');
  });

  it('survives text with no escapes at all', () => {
    expect(ansiSegments('plain')).toEqual([{ text: 'plain', rgb: null }]);
    expect(stripAnsi('plain')).toBe('plain');
  });
});

describe('parseSelection', () => {
  it('reads a real status line', () => {
    expect(parseSelection(LIVE_STATUS)).toEqual({
      profile: '',
      preset: 'copilot',
      domains: ['development', 'testing'],
      pending: false,
    });
  });

  it('reads a profile when the session has one', () => {
    expect(parseSelection(WITH_PROFILE)).toMatchObject({
      profile: 'reviewer',
      preset: 'copilot',
      domains: ['platform'],
    });
  });

  it('reports a pending switch from the warning colour', () => {
    expect(parseSelection(PENDING_STATUS).pending).toBe(true);
    expect(parseSelection(LIVE_STATUS).pending).toBe(false);
  });

  it('returns nothing for an empty or cleared status', () => {
    expect(parseSelection('')).toEqual(emptySelection);
    expect(parseSelection('   ')).toEqual(emptySelection);
  });

  it('handles a mode with no domains', () => {
    expect(parseSelection('[minimal]')).toMatchObject({ preset: 'minimal', domains: [] });
  });
});

describe('modes', () => {
  it('keeps the distinct mode icons when no plugin registry is loaded', () => {
    expect(Object.fromEntries(resolveModes({}, []).map(({ name, icon }) => [name, icon]))).toMatchObject({
      help: HelpIcon,
      plan: ListIcon,
      goal: TargetIcon,
      voice: AudioLinesIcon,
    });
  });
  it('prefers the journaled catalog over status inference when the runtime reports one', () => {
    const modes = resolveModes({ 'plan-mode': '' }, [], {
      version: 1,
      revision: 3,
      modes: [
        {
          id: 'help',
          label: 'Help',
          description: '',
          order: 10,
          activation: 'active',
          condition: 'ready',
          actions: [],
        },
        {
          id: 'plan',
          label: 'Plan',
          description: '',
          order: 20,
          activation: 'inactive',
          condition: 'ready',
          actions: [],
        },
      ],
    });
    const byName = Object.fromEntries(modes.map((mode) => [mode.name, mode]));

    // Help publishes no status yet reads on, straight from the catalog.
    expect(byName.help).toMatchObject({ id: 'help', availability: 'on', keys: 'h e' });
    expect(byName.plan).toMatchObject({ id: 'plan', availability: 'off' });
    expect(byName.calendar).toBeUndefined();
    // Declared modes the catalog lacks stay listed as unavailable.
    expect(byName.goal.availability).toBe('unavailable');
    expect(byName.workflow).toBeUndefined();
  });

  it('drives the mode its key drives, which is not always the one it is named after', () => {
    // SPC v e toggles autonomous capture, which the runtime registers as
    // 'voice-auto'; 'voice' is the one-shot dictation command on v v. A row
    // that sent its own label would reach the wrong mode.
    const modes = resolveModes({ 'po-voice': 'listening' }, []);
    const voice = modes.find((mode) => mode.name === 'voice');

    expect(voice?.id).toBe('voice-auto');
    expect(voice?.availability).toBe('on');
  });

  it('sends a mode whose id matches its name unchanged', () => {
    const modes = resolveModes({ goal: 'ship the gate' }, []);

    expect(modes.find((mode) => mode.name === 'goal')?.id).toBe('goal');
  });

  it('separates a mode that is absent from one that is merely off', () => {
    const modes = resolveModes({ 'plan-mode': '', goal: 'ship the gate' }, []);
    const byName = Object.fromEntries(modes.map((mode) => [mode.name, mode]));

    expect(byName.plan.availability).toBe('off');
    expect(byName.goal.availability).toBe('on');
    expect(byName.goal.detail).toBe('ship the gate');
    expect(byName.calendar).toBeUndefined();
    expect(byName.help.availability).toBe('unavailable');
  });

  it('does not infer a calendar mode from its layer status', () => {
    expect(resolveModes({ 'po-calendar': 'Calendar ready' }, []).some((mode) => mode.name === 'calendar')).toBe(false);
  });

  it('does not infer a workflow mode from its progress widget', () => {
    expect(resolveModes({}, ['workflow-mcp-progress']).some((mode) => mode.name === 'workflow')).toBe(false);
  });

  it('strips colour out of the detail it shows', () => {
    const modes = resolveModes({ goal: '\u001B[38;2;236;190;123mheld\u001B[39m' }, []);
    expect(modes.find((mode) => mode.name === 'goal')?.detail).toBe('held');
  });

  it('hides opt-in modes until the session reports them', () => {
    expect(resolveModes({}, []).map((mode) => mode.name)).toEqual(['help', 'plan', 'goal', 'voice']);
    expect(resolveModes({ 'po-computer-use-mode': '' }, []).find((mode) => mode.name === 'computer use')).toMatchObject(
      {
        availability: 'off',
      },
    );
  });

  it('hides Desktop catalog rows, settings and activity groups from browsers, not just missing statuses', () => {
    const Mark = () => null;
    resetWebPlugins();
    installWebPlugins([
      defineWebPlugin({
        id: 'computer-use',
        modes: [{ name: 'computer use', modeId: 'computer-use', keys: 'c e', icon: Mark, desktopOnly: true }],
        settingsSections: [
          { id: 'computer-use', label: 'Computer use', detail: 'Desktop control', fields: [], desktopOnly: true },
        ],
        activityGroups: [{ name: 'computer-use', keys: 'c e', desktopOnly: true }],
      }),
    ]);
    const catalog = {
      version: 1 as const,
      revision: 1,
      modes: [
        {
          id: 'computer-use',
          label: 'Computer Use',
          description: '',
          order: 450,
          activation: 'active' as const,
          condition: 'ready' as const,
          actions: [],
        },
      ],
    };
    try {
      expect(resolveModes({}, [], catalog)).toEqual([]);
      expect(pluginSettingsSections()).toEqual([]);
      expect(pluginActivityGroups()).toEqual([]);
      setWebPluginHostPlatform('desktop');
      // The catalog row carries the mark its package declared.
      expect(resolveModes({}, [], catalog)).toMatchObject([{ id: 'computer-use', availability: 'on', icon: Mark }]);
      expect(pluginSettingsSections()).toHaveLength(1);
      expect(pluginActivityGroups()).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
      resetWebPlugins();
    }
  });

  it('prefers plugin-declared modes over the packaged fallback, in declared order', () => {
    resetWebPlugins();
    installWebPlugins([
      defineWebPlugin({
        id: 'demo',
        modes: [
          { name: 'zeta', keys: 'z e', statusKey: 'zeta-mode', order: 20 },
          { name: 'alpha', keys: 'a e', order: 10 },
        ],
      }),
    ]);
    try {
      const modes = resolveModes({ 'zeta-mode': 'running' }, []);
      expect(modes.map((mode) => mode.name)).toEqual(['alpha', 'zeta']);
      expect(modes[1]).toMatchObject({ availability: 'on', detail: 'running' });
      // No signal declared means unavailable, same as the fallback semantics.
      expect(modes[0]?.availability).toBe('unavailable');
    } finally {
      resetWebPlugins();
    }
  });
});

describe('selectionAxes', () => {
  it('keeps an unpublished axis off the bar and reads the published one', () => {
    expect(selectionAxes({})).toEqual([]);
    expect(selectionAxes({ 'po-profile': '' })).toEqual([
      { name: 'profile', command: 'profile', values: [], emptyLabel: 'None', multi: false },
    ]);
  });

  it('strips colour out of the selection it shows', () => {
    const axes = selectionAxes({ 'po-profile': '\u001B[38;2;152;190;101mreviewer\u001B[39m' });
    expect(axes[0]?.values).toEqual(['reviewer']);
  });

  it('splits a multi axis on commas, since several domains compose at once', () => {
    expect(selectionAxes({ 'po-domain': 'development, testing,' })).toEqual([
      {
        name: 'domains',
        command: 'domains',
        values: ['development', 'testing'],
        emptyLabel: 'no domains',
        multi: true,
      },
    ]);
    expect(selectionAxes({ 'po-domain': '' })[0]?.values).toEqual([]);
  });

  it('lists the axes in their declared order', () => {
    expect(selectionAxes({ 'po-domain': 'default', 'po-profile': 'reviewer' }).map((axis) => axis.name)).toEqual([
      'profile',
      'domains',
    ]);
  });

  it('prefers plugin-declared axes over the packaged fallback, in declared order', () => {
    resetWebPlugins();
    installWebPlugins([
      defineWebPlugin({
        id: 'demo',
        selectionAxes: [
          { name: 'zeta', command: 'zeta', statusKey: 'zeta-axis', emptyLabel: 'no zeta', order: 20 },
          { name: 'alpha', command: 'alpha', statusKey: 'alpha-axis', emptyLabel: 'no alpha', order: 10 },
        ],
      }),
    ]);
    try {
      expect(selectionAxes({ 'zeta-axis': 'z', 'alpha-axis': '', 'po-profile': 'not declared any more' })).toEqual([
        { name: 'alpha', command: 'alpha', values: [], emptyLabel: 'no alpha', multi: false },
        { name: 'zeta', command: 'zeta', values: ['z'], emptyLabel: 'no zeta', multi: false },
      ]);
    } finally {
      resetWebPlugins();
    }
  });
});

describe('activityGroups', () => {
  it('observes card visibility independently and resolves hidden launchers only in eligible sessions', () => {
    const release = vi.fn();
    const subscribe = vi.fn(() => release);
    const tab = () => ({ id: 'tasks', label: 'Tasks', panel: () => null });
    installWebPlugins([
      defineWebPlugin({
        id: 'task',
        activityGroups: [
          {
            name: 'tasks',
            keys: 't l',
            transientTab: tab,
            statusKey: 'task',
            visibility: { subscribe, isVisible: (id) => id !== 'empty' },
          },
        ],
      }),
    ]);
    const listener = vi.fn();
    const stop = subscribeActivitySources(listener, 'empty');
    try {
      expect(subscribe).toHaveBeenCalledWith(listener);
      expect(activityGroups({ task: 'idle' }, [], 'empty')).toEqual([]);
      expect(activityGroups({ task: 'idle' }, [], 'done')).toHaveLength(1);
      expect(resolveActivityDestination([], 'tasks', 'empty')?.transientTab).toBe(tab);
      expect(resolveActivityDestination([], 'missing', 'empty')).toBeUndefined();
    } finally {
      stop();
      resetWebPlugins();
    }
    expect(release).toHaveBeenCalledOnce();
  });
  const subagentsTab = () => ({ id: 'subagents-fleet', label: 'subagents', panel: () => null });
  const workflowsTab = () => ({ id: 'workflows-runs', label: 'workflows', panel: () => null });
  let activeWorkflowSession: string | null = null;
  const installOwners = (): void => {
    activeWorkflowSession = null;
    installWebPlugins([
      defineWebPlugin({
        id: 'subagents',
        activityGroups: [
          { name: 'agents', keys: 'a r', statusKey: 'po-team-agents', transientTab: subagentsTab, order: 10 },
        ],
      }),
      defineWebPlugin({
        id: 'runner',
        activityGroups: [{ name: 'runners', keys: 'r l', statusKey: 'po-runner-runners', order: 20 }],
      }),
      defineWebPlugin({
        id: 'workflows',
        activityGroups: [
          {
            name: 'workflows',
            keys: 'w r',
            widgetKeys: ['workflow-mcp-progress', 'workflow-mcp-follow'],
            activeSource: {
              subscribe: () => () => undefined,
              isActive: (sessionId) => sessionId !== null && sessionId === activeWorkflowSession,
            },
            transientTab: workflowsTab,
            order: 30,
          },
        ],
      }),
    ]);
  };

  it('has no host-side table: a session signal with no owning package shows nothing', () => {
    expect(activityGroups({ 'po-team-agents': '2 running', 'po-runner-runners': '' }, ['workflow-mcp-follow'])).toEqual(
      [],
    );
  });

  it('keeps a package-owned launcher group visible before the session signals work', () => {
    installOwners();
    try {
      const idle = activityGroups({}, []);
      expect(idle.map((group) => group.name)).toEqual(['workflows']);
      expect(idle[0]).toEqual({
        name: 'workflows',
        keys: 'w r',
        summary: '',
        active: false,
        transientTab: workflowsTab,
      });

      const groups = activityGroups({ 'po-runner-runners': '', 'po-team-agents': '2 running' }, []);
      expect(groups.map((group) => group.name)).toEqual(['agents', 'runners', 'workflows']);
      expect(groups[0]).toEqual({
        name: 'agents',
        keys: 'a r',
        summary: '2 running',
        active: true,
        transientTab: subagentsTab,
      });
      expect(groups[1]).toEqual({ name: 'runners', keys: 'r l', summary: '', active: false });
    } finally {
      resetWebPlugins();
    }
  });

  it('carries a declared icon through status, widget and source groups', () => {
    const Icon = () => null;
    installWebPlugins([
      defineWebPlugin({
        id: 'icons',
        activityGroups: [
          { name: 'status', keys: '', icon: Icon, statusKey: 'status-key', order: 10 },
          { name: 'widget', keys: '', icon: Icon, widgetKeys: ['widget-key'], order: 20 },
          {
            name: 'source',
            keys: '',
            icon: Icon,
            activeSource: { subscribe: () => () => undefined, isActive: () => false },
            order: 30,
          },
        ],
      }),
    ]);
    try {
      const groups = activityGroups({ 'status-key': 'on' }, ['widget-key']);
      expect(groups.map((group) => [group.name, group.icon])).toEqual([
        ['status', Icon],
        ['widget', Icon],
        ['source', Icon],
      ]);
    } finally {
      resetWebPlugins();
    }
  });

  it('carries a declared label through status, widget and source groups and omits it otherwise', () => {
    const source = { subscribe: () => () => undefined, isActive: () => false };
    installWebPlugins([
      defineWebPlugin({
        id: 'labels',
        activityGroups: [
          { name: 'status', keys: '', label: 'Status label', statusKey: 'status-key', order: 10 },
          { name: 'widget', keys: '', label: 'Widget label', widgetKeys: ['widget-key'], order: 20 },
          { name: 'source', keys: '', label: 'Source label', activeSource: source, order: 30 },
          { name: 'plain', keys: '', activeSource: source, order: 40 },
        ],
      }),
    ]);
    try {
      const groups = activityGroups({ 'status-key': 'on' }, ['widget-key']);
      expect(groups.map((group) => [group.name, group.label])).toEqual([
        ['status', 'Status label'],
        ['widget', 'Widget label'],
        ['source', 'Source label'],
        ['plain', undefined],
      ]);
      expect('label' in groups[3]!).toBe(false);
    } finally {
      resetWebPlugins();
    }
  });

  it('resolves translated labels on every signal path without translating group identity or protocol data', () => {
    const source = { subscribe: () => () => undefined, isActive: () => false };
    installWebPlugins([
      defineWebPlugin({
        id: 'translated-labels',
        activityGroups: [
          {
            name: 'tasks',
            order: 10,
            keys: 't l',
            label: (t) => t('task.activityGroup.label', 'Tasks'),
            statusKey: 'raw-status',
          },
          {
            name: 'agents',
            order: 20,
            keys: 'a r',
            label: (t) => t('team.activityGroup.label', 'Agents'),
            widgetKeys: ['raw-widget'],
          },
          {
            name: 'browser',
            order: 30,
            keys: 'g b',
            label: (t) => t('browse.activityGroup.label', 'Browser'),
            activeSource: source,
          },
          { name: 'git', order: 40, keys: '', label: 'Git', activeSource: source },
          { name: 'ios', order: 50, keys: '', label: 'iOS', activeSource: source },
        ],
      }),
    ]);
    const read = () => activityGroups({ 'raw-status': 'raw summary' }, ['raw-widget']);
    try {
      expect(read().map((group) => group.label)).toEqual(['Tasks', 'Agents', 'Browser', 'Git', 'iOS']);
      registerLocaleCatalog('zh-CN', {
        'task.activityGroup.label': '任务',
        'team.activityGroup.label': '智能体',
        'browse.activityGroup.label': '浏览器',
      });
      setLocale('zh-CN');
      const groups = read();
      expect(groups.map((group) => group.label)).toEqual(['任务', '智能体', '浏览器', 'Git', 'iOS']);
      expect(groups.map((group) => group.name)).toEqual(['tasks', 'agents', 'browser', 'git', 'ios']);
      expect(groups[0]).toMatchObject({ keys: 't l', summary: 'raw summary' });
      setLocale('en');
      expect(read().map((group) => group.label)).toEqual(['Tasks', 'Agents', 'Browser', 'Git', 'iOS']);
    } finally {
      resetLocaleForTests();
      resetWebPlugins();
    }
  });

  it('uses session-owned workflow state without marking another session as active', () => {
    installOwners();
    try {
      const progress = activityGroups({}, ['workflow-mcp-progress'], 's1');
      expect(progress.map((group) => group.name)).toEqual(['workflows']);
      expect(progress[0]).toMatchObject({ transientTab: workflowsTab, active: false });

      activeWorkflowSession = 's1';
      expect(activityGroups({}, [], 's1')[0]).toMatchObject({ transientTab: workflowsTab, active: true });
      expect(activityGroups({}, [], 's2')[0]).toMatchObject({ transientTab: workflowsTab, active: false });
    } finally {
      resetWebPlugins();
    }
  });

  it('keeps an idle Calendar launcher visible with the mode off', () => {
    installWebPlugins([
      defineWebPlugin({
        id: 'calendar',
        activityGroups: [{ name: 'calendar', keys: 'c a', statusKey: 'po-calendar' }],
      }),
    ]);
    try {
      expect(activityGroups({ 'po-calendar': '' }, [])).toEqual([
        { name: 'calendar', keys: 'c a', summary: '', active: false },
      ]);
      expect(activityGroups({}, [])).toEqual([]);
    } finally {
      resetWebPlugins();
    }
  });

  it('shows a global active source even when the focused session reports an empty status', () => {
    let globalVoiceActive = false;
    installWebPlugins([
      defineWebPlugin({
        id: 'voice',
        activityGroups: [
          {
            name: 'voice',
            keys: 'v e',
            statusKey: 'po-voice',
            hideWhenEmpty: true,
            activeSource: {
              subscribe: () => () => undefined,
              isActive: () => globalVoiceActive,
            },
          },
        ],
      }),
    ]);
    try {
      expect(activityGroups({ 'po-voice': '' }, [], 'other-session')).toEqual([]);
      expect(activityGroups({}, [], 'other-session')).toEqual([]);
      globalVoiceActive = true;
      expect(activityGroups({ 'po-voice': '' }, [], 'other-session')).toEqual([
        { name: 'voice', keys: 'v e', summary: '', active: true },
      ]);
      expect(activityGroups({}, [], null)).toEqual([{ name: 'voice', keys: 'v e', summary: '', active: true }]);
      globalVoiceActive = false;
      expect(activityGroups({}, [], 'other-session')).toEqual([]);
    } finally {
      resetWebPlugins();
    }
  });

  it('drops a hideWhenEmpty group while its session reports nothing, and brings it back after', () => {
    // A cleared status arrives as an empty string rather than an absent key,
    // because the same map tells the selection bar which modes exist. A
    // group whose whole content is what the session is doing opts out of that
    // one-way door; a group that is also a launcher does not.
    installWebPlugins([
      defineWebPlugin({
        id: 'goal',
        activityGroups: [{ name: 'goal', keys: 'g e', statusKey: 'po-goal-current', hideWhenEmpty: true }],
      }),
      defineWebPlugin({
        id: 'runner',
        activityGroups: [{ name: 'runners', keys: 'r l', statusKey: 'po-runner-runners' }],
      }),
    ]);
    try {
      const idle = activityGroups({ 'po-goal-current': '', 'po-runner-runners': '' }, []);
      expect(idle.map((group) => group.name)).toEqual(['runners']);

      const working = activityGroups({ 'po-goal-current': 'active 4m · ship it', 'po-runner-runners': '' }, []);
      expect(working.map((group) => group.name)).toEqual(['goal', 'runners']);

      // Whitespace and colour are not content either.
      expect(activityGroups({ 'po-goal-current': '  ' }, [])).toEqual([]);
    } finally {
      resetWebPlugins();
    }
  });

  it('scopes activity groups and dock faces to the requested sessionId over the active session', () => {
    const Panel = () => null;
    installSessionWebPlugins('parent', [
      defineWebPlugin({
        id: 'parent-only',
        activityGroups: [{ name: 'parent-group', keys: 'p', statusKey: 'parent-status' }],
        dockFaces: [{ id: 'parent-face', label: 'Parent face', panel: Panel }],
      }),
    ]);
    installSessionWebPlugins('child', [
      defineWebPlugin({
        id: 'child-only',
        activityGroups: [
          { name: 'approval', keys: 'a', statusKey: 'approval', marksBackgroundWork: false },
          { name: 'runners', keys: 'r', statusKey: 'runners' },
        ],
        dockFaces: [{ id: 'child-face', label: 'Child face', panel: Panel }],
      }),
    ]);
    activateWebPluginSession('parent');
    try {
      expect(pluginDockFaces('child').map((face) => face.id)).toEqual(['child-face']);
      expect(pluginDockFaces('parent').map((face) => face.id)).toEqual(['parent-face']);
      const childGroups = activityGroups({ approval: '1 pending', runners: '1 running' }, [], 'child');
      expect(childGroups.map((group) => group.name)).toEqual(['approval', 'runners']);
      expect(isBackgroundBusy(childGroups[0]!)).toBe(false);
      expect(isBackgroundBusy(childGroups[1]!)).toBe(true);
    } finally {
      resetWebPlugins();
    }
  });
});

describe('a catalog mode that cannot run here', () => {
  const catalog = (
    actions: {
      id: string;
      enabled: boolean;
      transition?: 'activate' | 'deactivate';
      disabledReason?: string;
      needsInput?: boolean;
    }[],
  ) => ({
    version: 1 as const,
    revision: 1,
    modes: [
      {
        id: 'voice-auto',
        label: 'Autonomous voice',
        description: 'autonomous capture',
        order: 30,
        activation: 'inactive' as const,
        condition: 'ready',
        actions: actions.map((action) => ({
          label: action.id,
          description: '',
          needsInput: false,
          ...action,
        })),
      },
    ],
  });

  it('shows Voice only while autonomous mode is on, independently of footer status', () => {
    installWebPlugins([
      defineWebPlugin({
        id: 'voice',
        activityGroups: [{ name: 'voice', keys: 'v e', statusKey: 'po-voice', requiredMode: 'voice-auto' }],
      }),
    ]);
    try {
      const off = catalog([]);
      const on = { ...off, modes: off.modes.map((mode) => ({ ...mode, activation: 'active' as const })) };
      const starting = { ...off, modes: off.modes.map((mode) => ({ ...mode, activation: 'activating' as const })) };
      expect(activityGroups({}, [], 's', undefined, starting)).toMatchObject([{ name: 'voice' }]);
      expect(activityGroups({ 'po-voice': 'manual' }, [], 's', undefined, off)).toEqual([]);
      expect(activityGroups({}, [], 's', undefined, on)).toMatchObject([{ name: 'voice' }]);
      expect(activityGroups({ 'po-voice': 'listening' }, [], 's', undefined, off)).toEqual([]);
    } finally {
      resetWebPlugins();
    }
  });
  it('shows a requiredMode group when its activeSource is active, while staying hidden when idle', () => {
    let active = false;
    installWebPlugins([
      defineWebPlugin({
        id: 'voice',
        activityGroups: [
          {
            name: 'voice',
            keys: 'v e',
            statusKey: 'po-voice',
            requiredMode: 'voice-auto',
            marksBackgroundWork: false,
            activeSource: {
              subscribe: () => () => {},
              isActive: () => active,
            },
          },
        ],
      }),
    ]);
    try {
      const off = catalog([]);
      expect(activityGroups({}, [], 's', undefined, off)).toEqual([]);
      active = true;
      expect(activityGroups({}, [], 's', undefined, off)).toMatchObject([
        { name: 'voice', active: true, marksBackgroundWork: false },
      ]);
      expect(activityGroups({}, [], 'other', undefined, off)).toMatchObject([
        { name: 'voice', active: true, marksBackgroundWork: false },
      ]);
    } finally {
      resetWebPlugins();
    }
  });
  it('matches the packaged voice row by mode id when its live label differs', () => {
    const modes = resolveModes({}, [], catalog([{ id: 'activate', enabled: true }]));

    expect(modes.filter((mode) => mode.id === 'voice-auto')).toHaveLength(1);
    expect(modes.find((mode) => mode.name === 'voice')).toMatchObject({ id: 'voice-auto', availability: 'off' });
    expect(modes.some((mode) => mode.name === 'autonomous voice')).toBe(false);
  });

  it('is unavailable, and carries the mode own words for why', () => {
    const [voice] = resolveModes(
      {},
      [],
      catalog([
        { id: 'activate', enabled: false, disabledReason: 'Autonomous voice requires an interactive session.' },
        { id: 'deactivate', enabled: false, disabledReason: 'Autonomous voice requires an interactive session.' },
      ]),
    );

    expect(voice.availability).toBe('unavailable');
    expect(voice.unavailableReason).toBe('Autonomous voice requires an interactive session.');
  });

  it('is off, not unavailable, while one action can still run', () => {
    const [voice] = resolveModes(
      {},
      [],
      catalog([
        { id: 'activate', enabled: true },
        { id: 'deactivate', enabled: false, disabledReason: 'Autonomous voice is disabled.' },
      ]),
    );

    expect(voice.availability).toBe('off');
    expect(voice.unavailableReason).toBe('');
  });

  it('stays on while it is running, whatever its actions report', () => {
    const projection = catalog([{ id: 'activate', enabled: false, disabledReason: 'already enabled' }]);
    const running = { ...projection, modes: [{ ...projection.modes[0], activation: 'active' as const }] };

    // An active mode with every action disabled is still active, and saying
    // otherwise would hide a mode that is doing something right now.
    expect(resolveModes({}, [], running)[0].availability).toBe('on');
  });

  it('offers Stop during Voice startup without losing progress or bypassing action guards', () => {
    const projection = catalog([{ id: 'activate', enabled: true }]);
    const voice = { ...projection.modes[0], activation: 'activating' as const };
    const stop = { ...voice.actions[0], id: 'deactivate' };
    const row = (action: typeof stop, detail?: string) =>
      resolveModes({}, [], { ...projection, modes: [{ ...voice, detail, actions: [...voice.actions, action] }] })[0];

    expect(row(stop)).toMatchObject({ availability: 'on', toggle: 'deactivate', detail: 'activating' });
    expect(row(stop, 'Waiting for microphone').detail).toBe('Waiting for microphone');
    expect(row({ ...stop, enabled: false }).toggle).toBeUndefined();
    expect(row({ ...stop, needsInput: true }).toggle).toBeUndefined();
  });

  it('flips in one click with the enabled activate or deactivate action', () => {
    const actions = [
      { id: 'activate', enabled: false },
      { id: 'deactivate', enabled: true },
      { id: 'doctor', enabled: true },
    ];
    const projection = catalog(actions);
    const running = { ...projection, modes: [{ ...projection.modes[0], activation: 'active' as const }] };

    expect(resolveModes({}, [], running)[0].toggle).toBe('deactivate');
    expect(resolveModes({}, [], catalog([{ id: 'activate', enabled: true }]))[0].toggle).toBe('activate');
    expect(resolveModes({}, [], catalog([{ id: 'doctor', enabled: true }]))[0].toggle).toBeUndefined();
    expect(
      resolveModes({}, [], catalog([{ id: 'activate', enabled: true, needsInput: true }]))[0].toggle,
    ).toBeUndefined();
    // Goal has no deactivate: its input-free `end` is the off switch.
    const goal = catalog([
      { id: 'start', enabled: false, needsInput: true },
      { id: 'end', transition: 'deactivate', enabled: true },
    ]);
    const goalOn = { ...goal, modes: [{ ...goal.modes[0], activation: 'active' as const }] };
    expect(resolveModes({}, [], goalOn)[0].toggle).toBe('end');
    expect(resolveModes({}, [], goal)[0].toggle).toBeUndefined();
  });
});

describe('fileLinkFor', () => {
  const tabFor = (id: string) => ({ id, label: id, panel: () => null });

  it('answers nothing while no plugin tracks files', () => {
    try {
      installWebPlugins([defineWebPlugin({ id: 'quiet' })]);
      expect(fileLinkFor('s1', 'src/app.ts')).toBeUndefined();
    } finally {
      resetWebPlugins();
    }
  });

  it('takes the first source that claims the path, and leaves the rest plain', () => {
    try {
      installWebPlugins([
        defineWebPlugin({
          id: 'first',
          fileLinks: {
            subscribe: () => () => undefined,
            fingerprint: () => 'src/app.ts',
            resolve: (_sessionId, path) => (path === 'src/app.ts' ? tabFor('first-app') : undefined),
          },
        }),
        defineWebPlugin({
          id: 'second',
          fileLinks: {
            subscribe: () => () => undefined,
            fingerprint: () => 'src/app.ts docs/README.md',
            resolve: (_sessionId, path) =>
              path === 'src/app.ts'
                ? tabFor('second-app')
                : path === 'docs/README.md'
                  ? tabFor('second-readme')
                  : undefined,
          },
        }),
      ]);
      expect(fileLinkFor('s1', 'src/app.ts')?.id).toBe('first-app');
      expect(fileLinkFor('s1', 'docs/README.md')?.id).toBe('second-readme');
      expect(fileLinkFor('s1', 'flex gap-3')).toBeUndefined();
    } finally {
      resetWebPlugins();
    }
  });
  it('uses normal Files links when Author is off, including explicit untracked paths', () => {
    let active = false;
    const release = bindFileLinkModes({
      active: (sessionId) => (sessionId === 's1' && active ? ['author'] : []),
      subscribe: () => () => undefined,
    });
    try {
      installWebPlugins([
        defineWebPlugin({
          id: 'author',
          fileLinks: {
            requiredMode: 'author',
            subscribe: () => () => undefined,
            fingerprint: () => '',
            resolve: () => tabFor('author-file'),
            openPath: () => tabFor('author-file'),
          },
        }),
        defineWebPlugin({
          id: 'files',
          fileLinks: {
            subscribe: () => () => undefined,
            fingerprint: () => '',
            resolve: (_sessionId, path) => (path === 'tracked.ts' ? tabFor('files-preview') : undefined),
            openPath: () => tabFor('files-preview'),
          },
        }),
      ]);
      expect(fileLinkFor('s1', 'tracked.ts')?.id).toBe('files-preview');
      expect(fileTabForPath('s1', 'untracked.ts')?.id).toBe('files-preview');
      active = true;
      expect(fileTabForPath('s1', 'untracked.ts')?.id).toBe('author-file');
      expect(fileLinkFor('s1', 'tracked.ts')?.id).toBe('author-file');
      expect(fileTabForPath('s2', 'untracked.ts')?.id).toBe('files-preview');
      active = false;
      expect(fileTabForPath('s1', 'tracked.ts')?.id).toBe('files-preview');
      release();
      expect(fileLinkFor('s1', 'tracked.ts')?.id).toBe('files-preview');
    } finally {
      release();
      resetWebPlugins();
    }
  });
});

it('resolves file links from the requested session while ambient subscriptions stay focused', () => {
  resetWebPlugins();
  const source = (id: string) =>
    defineWebPlugin({
      id,
      fileLinks: {
        subscribe: () => () => {},
        fingerprint: () => id,
        resolve: () => ({ id, label: id, panel: () => null }),
      },
    });
  installSessionWebPlugins('source', [source('source-plugin')]);
  installSessionWebPlugins('focused', [source('focused-plugin')]);
  activateWebPluginSession('focused');
  expect(fileLinkFor('source', 'file')?.id).toBe('source-plugin');
  expect(fileTabForPath('source', 'file')?.id).toBe('source-plugin');
  expect(pluginFileLinks()[0]?.fingerprint('focused')).toBe('focused-plugin');
  resetWebPlugins();
});

it('passes the requested session canvas fills to prose and tool path lookups', () => {
  resetWebPlugins();
  try {
    const slot = defineSlot({ slot: 'author.canvas-type', parse: (data) => (data === 'board' ? data : null) });
    const source = defineWebPlugin({
      id: 'author',
      slots: [slot],
      fileLinks: {
        subscribe: () => () => {},
        fingerprint: () => '',
        resolve: (_session, path, data) => ({ id: data?.(slot)[0]?.data ?? 'preview', label: path, panel: () => null }),
        openPath: (_session, path, data) => ({
          id: data?.(slot)[0]?.data ?? 'preview',
          label: path,
          panel: () => null,
        }),
      },
    });
    const canvas = defineWebPlugin({ id: 'canvas', fills: [{ slot: slot.slot, id: 'board', data: 'board' }] });
    installSessionWebPlugins('canvas-session', [source, canvas]);
    installSessionWebPlugins('preview-session', [source]);
    activateWebPluginSession('preview-session');
    for (const path of ['map.canvas.json', 'artifact:map.canvas.json', 'temporary:map.canvas.json']) {
      for (const link of [fileLinkFor, fileTabForPath]) {
        expect(link('canvas-session', path)?.id).toBe('board');
        expect(link('preview-session', path)?.id).toBe('preview');
      }
    }
  } finally {
    resetWebPlugins();
  }
});
