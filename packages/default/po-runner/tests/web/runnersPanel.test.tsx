import { renderPlugin, slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { afterEach, describe, expect, it } from 'vitest';

import { webPlugin as scopedWebPlugin } from '../../generated/web';
import {
  RunnerShellPanel,
  runnerShellTab,
} from '../../src/extensions/workspaces/sessions/(frontend)/_components/RunnerShellPanel';
import { RunnersPanel } from '../../src/extensions/workspaces/sessions/(frontend)/_components/RunnersPanel';
import { RunnersActivitySection } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/RunnersActivitySection';
const webPlugin = {
  id: scopedWebPlugin.id,
  ...scopedWebPlugin.host,
  ...scopedWebPlugin.workspace,
  ...scopedWebPlugin.session,
};
import { runnerRunsChannel, runners } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/runnersStore';
import type { RunnerRunView } from '../../src/types/webRunners';

const run = (id: string, state: 'running' | 'completed'): RunnerRunView =>
  ({
    id,
    name: id,
    command: `pnpm ${id}`,
    cwd: '/workspace/repo',
    state,
    pid: 900,
    backend: 'rmux',
    interactive: false,
    startedAt: new Date(0).toISOString(),
    logPath: `/logs/${id}.log`,
  }) as unknown as RunnerRunView;

afterEach(() => runners.reset());

describe('the runners group tab', () => {
  it('is opened from the group name, which is what gives the dock its hover underline', () => {
    // The host renders a group carrying a transientTab as a button; without
    // one the name is a plain label and there is nothing to click.
    const group = webPlugin.activityGroups?.find((entry) => entry.name === 'runners');

    expect(group?.transientTab).toBeDefined();
    expect(group?.transientTab?.().id).toBe('runner-runs');
    expect(group?.hideWhenEmpty).toBeUndefined();
    expect(group?.statusKey).toBeUndefined();
  });

  it('keeps the fill under the same name, so the dock still renders it inside the group', () => {
    const group = webPlugin.activityGroups?.find((entry) => entry.name === 'runners');
    const fill = webPlugin.fills?.find((entry) => entry.slot === 'activity.runners');

    expect(fill?.id).toBe(group?.name);
  });
});

describe('the runners activity section', () => {
  it('offers a launch from an idle focused session, but not with nothing focused', () => {
    const focused = slotPropsFixture({ sessionId: 's1' });
    const idle = renderPlugin(RunnersActivitySection, focused.props);
    expect(idle.includes('Launch a runner')).toBe(true);

    const unfocused = slotPropsFixture({ sessionId: null });
    const empty = renderPlugin(RunnersActivitySection, unfocused.props);
    expect(empty.error).toBeUndefined();
    expect(empty.includes('Launch a runner')).toBe(false);
    expect(empty.includes('Open a session to start a runner.')).toBe(true);
  });

  it('lists only live runners with tty and pending-stop state', () => {
    runnerRunsChannel.apply(
      's1',
      runnerRunsChannel.parse({
        runs: [
          { ...run('tty', 'running'), interactive: true },
          run('plain', 'running'),
          { ...run('brief', 'running'), startedAt: new Date().toISOString() },
          run('finished', 'completed'),
        ],
      })!,
    );
    runners.update('s1', (current) => ({ ...current, stopRequested: ['tty'] }));
    const { props } = slotPropsFixture({ sessionId: 's1' });

    const rendered = renderPlugin(RunnersActivitySection, props);

    expect(rendered.error).toBeUndefined();
    expect(rendered.includes('tty')).toBe(true);
    expect(rendered.includes('Stopping…')).toBe(true);
    expect(rendered.includes('pnpm tty')).toBe(true);
    expect(rendered.includes('pnpm plain')).toBe(true);
    expect(rendered.html).toContain('data-stopping="false"');
    expect(rendered.includes('finished')).toBe(false);
    expect(rendered.includes('brief')).toBe(false);
    expect(rendered.html).toContain('data-stopping="true"');
  });
});
describe('the runners panel', () => {
  it('shows loading, not the empty state, until the hub first reports the session', () => {
    const { props } = slotPropsFixture({ sessionId: 's1' });

    const rendered = renderPlugin(RunnersPanel, props);

    expect(rendered.error).toBeUndefined();
    expect(rendered.html).toContain('data-testid="runners-panel-loading"');
    expect(rendered.includes('Loading runners')).toBe(true);
    expect(rendered.includes('Nothing running yet')).toBe(false);
  });

  it('says nothing is running rather than showing an empty grid', () => {
    runnerRunsChannel.apply('s1', runnerRunsChannel.parse({ runs: [] })!);
    const { props } = slotPropsFixture({ sessionId: 's1' });

    const rendered = renderPlugin(RunnersPanel, props);

    expect(rendered.error).toBeUndefined();
    expect(rendered.includes('Nothing running yet')).toBe(true);
  });

  it('shows the selected runner with its command and where it runs', () => {
    runnerRunsChannel.apply('s1', runnerRunsChannel.parse({ runs: [run('build', 'running')] })!);
    const { props } = slotPropsFixture({ sessionId: 's1' });

    const rendered = renderPlugin(RunnersPanel, props);

    expect(rendered.includes('build')).toBe(true);
    expect(rendered.includes('pnpm build')).toBe(true);
    // The folder sits in the collapsed command's hover title until expanded.
    expect(rendered.html).toContain('/workspace/repo');
    expect(rendered.includes('1 running')).toBe(true);
  });

  it('keeps recently finished runners selectable without counting them as running', () => {
    runnerRunsChannel.apply(
      's1',
      runnerRunsChannel.parse({ runs: [run('build', 'running'), run('lint', 'completed')] })!,
    );
    const { props } = slotPropsFixture({ sessionId: 's1' });

    const rendered = renderPlugin(RunnersPanel, props);

    expect(rendered.includes('pnpm build')).toBe(true);
    expect(rendered.html).toContain('runners-panel-pick-lint');
    expect(rendered.includes('1 running')).toBe(true);
  });

  it.each([0, 7])('opens the log and exit code for a completed shell (exit %i)', (code) => {
    runnerRunsChannel.apply(
      's1',
      runnerRunsChannel.parse({
        runs: [
          {
            ...run('brief', 'completed'),
            interactive: true,
            exit: { reason: 'completed', code, signal: null, finishedAt: new Date(1).toISOString() },
          },
        ],
      })!,
    );
    const { props } = slotPropsFixture({ sessionId: 's1' });

    const rendered = renderPlugin(RunnersPanel, props);

    expect(rendered.error).toBeUndefined();
    expect(rendered.includes('Nothing running')).toBe(true);
    expect(rendered.includes('Nothing running yet')).toBe(false);
    expect(rendered.html).toContain('runner-log-panel');
    expect(rendered.html).not.toContain('runner-shell-panel');
    expect(rendered.html).not.toContain('runner-log-terminal');
    expect(rendered.html).not.toContain('runner-log-stop');
    expect(rendered.includes(`exit ${code}`)).toBe(true);
    // Nonzero completed carries exit code inside the status badge itself, never duplicated.
    if (code !== 0) expect(rendered.html).not.toContain('runner-log-exit-code');
  });

  it('renders optional runner.panel slot when filled, collapses it when absent, and separates Failed from Finished', () => {
    const failed = {
      ...run('api', 'completed'),
      exit: { reason: 'completed', code: 2, signal: null, finishedAt: new Date(2).toISOString() },
    } as RunnerRunView;
    const clean = {
      ...run('lint', 'completed'),
      exit: { reason: 'completed', code: 0, signal: null, finishedAt: new Date(1).toISOString() },
    } as RunnerRunView;
    runnerRunsChannel.apply('s1', { runs: [run('dev', 'running'), failed, clean] });

    const emptySlot = slotPropsFixture({ sessionId: 's1' });
    const withoutFill = renderPlugin(RunnersPanel, emptySlot.props);
    expect(withoutFill.html).not.toContain('data-testid="runners-panel-slot"');
    expect(withoutFill.html).toContain('data-testid="runners-panel-failed-toggle"');
    expect(withoutFill.html).toContain('runners-panel-pick-lint');

    const withFill = renderPlugin(RunnersPanel, {
      ...emptySlot.props,
      renderSlot: (slot) => (slot === 'runner.panel' ? <div data-testid="fake-scripts-band">Scripts</div> : []),
    });
    expect(withFill.html).toContain('data-testid="runners-panel-slot"');
    expect(withFill.html).toContain('data-testid="fake-scripts-band"');
  });

  it('keeps hidden restore reachable when all shell runners are dismissed and uses shell-specific empty copy with scripts', () => {
    const failed = {
      ...run('api', 'completed'),
      exit: { reason: 'completed', code: 1, signal: null, finishedAt: new Date(2).toISOString() },
    } as RunnerRunView;
    runnerRunsChannel.apply('s1', { runs: [failed], scriptsPresent: true });
    runners.update('s1', (current) => ({ ...current, dismissed: ['api'] }));

    const { props } = slotPropsFixture({ sessionId: 's1' });
    const rendered = renderPlugin(RunnersPanel, props);
    expect(rendered.includes('No shell runners yet')).toBe(true);
    expect(rendered.includes('1 hidden · Show')).toBe(true);
  });

  it('hides Stop all, New runner, CommandBar, Dismiss, Stop, and Rerun when canInteract is false', () => {
    const failed = {
      ...run('api', 'completed'),
      exit: { reason: 'completed', code: 1, signal: null, finishedAt: new Date(2).toISOString() },
    } as RunnerRunView;
    runnerRunsChannel.apply('s1', {
      runs: [{ ...run('tty', 'running'), interactive: true }, run('dev', 'running'), failed],
    });
    const { props } = slotPropsFixture({ sessionId: 's1', canInteract: false });
    const rendered = renderPlugin(RunnersPanel, props);
    expect(rendered.html).not.toContain('runners-panel-stop-all');
    expect(rendered.html).not.toContain('runners-panel-new');
    expect(rendered.html).not.toContain('runners-panel-command');
    expect(rendered.html).not.toContain('runners-panel-dismiss-api');
    expect(rendered.html).not.toContain('runner-shell-panel');
    expect(rendered.html).toContain('runner-log-panel');
    expect(rendered.html).not.toContain('runner-log-stop');
    expect(rendered.html).not.toContain('runner-log-rerun');
  });

  it('offers one command bar to start a runner, with a shell when nothing is typed', () => {
    const { props } = slotPropsFixture({ sessionId: 's1' });

    const rendered = renderPlugin(RunnersPanel, props);

    expect(rendered.html).toContain('runners-panel-command');
    expect(rendered.includes('Open shell')).toBe(true);
  });

  it('offers no launch control with nothing focused, because there is no session to send to', () => {
    const { props } = slotPropsFixture({ sessionId: null });

    const rendered = renderPlugin(RunnersPanel, props);

    expect(rendered.error).toBeUndefined();
    expect(rendered.html).not.toContain('runners-panel-run');
  });

  it('renders with nothing focused, the state an empty cockpit opens in', () => {
    const { props } = slotPropsFixture({ sessionId: null });

    const rendered = renderPlugin(RunnersPanel, props);

    expect(rendered.error).toBeUndefined();
  });
});

describe('the attached shell', () => {
  it('lists every running runner as a pick, so a plain one stays reachable beside a terminal', () => {
    runnerRunsChannel.apply(
      's1',
      runnerRunsChannel.parse({
        runs: [run('plain', 'running'), { ...run('tty', 'running'), interactive: true }],
      })!,
    );
    const { props } = slotPropsFixture({ sessionId: 's1' });

    const rendered = renderPlugin(RunnersPanel, props);

    expect(rendered.html).toContain('runners-panel-pick-plain');
    expect(rendered.html).toContain('runners-panel-pick-tty');
    // The first is selected, and a non-interactive run has no pane to type into.
    expect(rendered.html).toContain('runner-log-panel');
  });

  it('names its tab after the runner, so two attached panes stay apart', () => {
    const tab = runnerShellTab({ ...run('tty', 'running'), interactive: true });

    expect(tab.id).toBe('runner-shell-tty');
    expect(tab.label).toBe('shell · tty');
  });

  it('renders while it is still attaching', () => {
    runnerRunsChannel.apply(
      's1',
      runnerRunsChannel.parse({ runs: [{ ...run('tty', 'running'), interactive: true }] })!,
    );
    const { props } = slotPropsFixture({ sessionId: 's1' });

    const rendered = renderPlugin(RunnerShellPanel, { ...props, runId: 'tty' });

    expect(rendered.error).toBeUndefined();
    expect(rendered.includes('attaching…')).toBe(true);
  });

  it('renders with nothing focused, the state an empty cockpit opens in', () => {
    const { props } = slotPropsFixture({ sessionId: null });

    const rendered = renderPlugin(RunnerShellPanel, { ...props, runId: 'tty' });

    expect(rendered.error).toBeUndefined();
  });
});
