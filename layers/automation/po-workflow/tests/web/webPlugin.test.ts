import {
  driveChannel,
  renderPlugin,
  slotPropsFixture,
  toolMessagePropsFixture,
} from '@agimon-ai/po-web-dashboard/testing';
import { type ComponentType, createElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it } from 'vitest';

import { webPlugin as scopedWebPlugin } from '../../generated/web';
import { catalog } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/catalogStore';
import { workflows } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/workflowsStore';
const webPlugin = {
  id: scopedWebPlugin.id,
  ...scopedWebPlugin.host,
  ...scopedWebPlugin.workspace,
  ...scopedWebPlugin.session,
};

/**
 * Every surface this plugin declares, rendered at least once.
 *
 * The host routes to these by name and catches whatever they throw, replacing
 * the row with a fallback. That makes a broken component invisible outside a
 * browser, and the browser suite is the only thing that has ever mounted one.
 */

const run = {
  runKey: 'blog-writing-4',
  displayName: 'blog-writing',
  stage: 'running',
  startedAt: new Date(0).toISOString(),
  workspace: 'repo',
  ownerSessionId: 's1',
  jobs: [
    {
      name: 'draft',
      phase: 'job',
      status: 'running',
      steps: [{ name: 'outline', status: 'running', ref: { kind: 'session', id: 'step-1' } }],
    },
  ],
};

const dockFace = () => webPlugin.dockFaces?.find((face) => face.id === 'workflow');
const activitySection = () => webPlugin.fills?.find((fill) => fill.slot === 'activity.workflows');
const overlay = () => webPlugin.fills?.find((fill) => fill.slot === 'overlay');

afterEach(() => {
  workflows.reset();
  catalog.reset();
});

describe('the workflows plugin surfaces', () => {
  it('declares no permanent tab; the group heading opens the temporary Workflows tab', () => {
    expect(webPlugin.tabs ?? []).toEqual([]);
    expect(webPlugin.modes ?? []).toEqual([]);
    expect(webPlugin.leaderBindings?.map((binding) => binding.id)).toEqual(['po-workflow.catalog']);
    expect(webPlugin.activityGroups?.find((group) => group.name === 'workflows')?.transientTab?.().id).toBe(
      'workflows-runs',
    );
  });

  it('lists every run in the Workflows tab and filters it by status', () => {
    const channel = webPlugin.channels?.find((candidate) => candidate.channel === 'workflow_runs');
    driveChannel(channel!, 's1', {
      runs: [
        run,
        { ...run, runKey: 'broken-1', displayName: 'broken', stage: 'error', errorMessage: 'specs failed' },
        { ...run, runKey: 'shipped-1', displayName: 'shipped', stage: 'completed', outcome: 'success' },
      ],
    });
    const tab = webPlugin.activityGroups?.find((group) => group.name === 'workflows')?.transientTab?.();
    const rendered = renderPlugin(tab!.panel, slotPropsFixture({ sessionId: 's1' }).props);

    expect(rendered.error).toBeUndefined();
    for (const key of ['blog-writing-4', 'broken-1', 'shipped-1'])
      expect(rendered.html).toContain(`data-testid="workflow-card-${key}"`);
    expect(rendered.html).toContain('data-run-filter="failed"');
    expect(rendered.includes('finish this workflow run.')).toBe(true);
    expect(rendered.includes('specs failed')).toBe(false);
    expect(rendered.html).toContain('data-testid="workflows-filter-failed"');
  });

  it('shows the workflow dock face only in a session that owns a run', () => {
    const face = dockFace();
    const channel = webPlugin.channels?.find((candidate) => candidate.channel === 'workflow_runs');
    expect(face?.visibility?.isVisible('s1')).toBe(false);

    driveChannel(channel!, 's1', { runs: [run, { ...run, runKey: 'handed-1', ownerSessionId: 's9' }] });
    expect(face?.visibility?.isVisible('s1')).toBe(true);
    // A run handed to another session's workflow session does not make the face appear here.
    driveChannel(channel!, 's2', { runs: [{ ...run, ownerSessionId: 's9', launcherSessionId: 's2' }] });
    expect(face?.visibility?.isVisible('s2')).toBe(false);
  });

  it('renders the dock face with the run, its active step and its jobs', () => {
    const channel = webPlugin.channels?.find((candidate) => candidate.channel === 'workflow_runs');
    driveChannel(channel!, 's1', { runs: [run] });
    const rendered = renderPlugin(dockFace()!.panel, slotPropsFixture({ sessionId: 's1' }).props);

    expect(rendered.error).toBeUndefined();
    expect(rendered.includes('blog-writing')).toBe(true);
    expect(rendered.includes('Active now')).toBe(true);
    expect(rendered.includes('outline')).toBe(true);
  });

  it('shows completed and upcoming nested steps without requiring a job click', () => {
    const channel = webPlugin.channels?.find((candidate) => candidate.channel === 'workflow_runs');
    driveChannel(channel!, 's1', {
      runs: [
        {
          ...run,
          jobs: [
            { name: 'pre', phase: 'pre', status: 'completed', steps: [{ name: 'prepare', status: 'completed' }] },
            ...run.jobs,
            { name: 'publish', phase: 'job', status: 'pending', steps: [{ name: 'ship', status: 'pending' }] },
          ],
        },
      ],
    });
    const rendered = renderPlugin(dockFace()!.panel, slotPropsFixture({ sessionId: 's1' }).props);
    expect(rendered.error).toBeUndefined();
    expect(rendered.html).toContain('data-testid="step-row-prepare"');
    expect(rendered.html).toContain('data-testid="step-row-ship"');
    expect(rendered.html).toContain('data-job-status="pending"');
    expect(rendered.html).toContain('disabled="" title="ship: Pending"');
  });

  it('keeps the idle activity section available as a workflow launcher', () => {
    const group = webPlugin.activityGroups?.find((group) => group.name === 'workflows');
    const section = activitySection();
    const rendered = renderPlugin(section!.component!, slotPropsFixture({ sessionId: 's1' }).props);

    expect(group?.activeSource?.isActive('s1')).toBe(false);
    expect(section?.id).toBe('workflows');
    expect(rendered.error).toBeUndefined();
    expect(rendered.includes('Idle')).toBe(true);
    expect(rendered.includes('Launch a workflow')).toBe(true);
  });

  it('renders the activity section with a run reported by the hub', () => {
    const channel = webPlugin.channels?.find((candidate) => candidate.channel === 'workflow_runs');
    driveChannel(channel!, 's1', { runs: [{ ...run, ownerSessionId: 'wf-1', launcherSessionId: 's1' }] });

    const rendered = renderPlugin(activitySection()!.component!, slotPropsFixture({ sessionId: 's1' }).props);

    expect(rendered.error).toBeUndefined();
    expect(rendered.includes('blog-writing')).toBe(true);
    expect(rendered.html).toContain('data-delegated="true"');
    expect(webPlugin.activityGroups?.find((group) => group.name === 'workflows')?.activeSource?.isActive('s1')).toBe(
      true,
    );
  });

  it('marks the activity group active only for healthy running runs', () => {
    const channel = webPlugin.channels?.find((candidate) => candidate.channel === 'workflow_runs');
    const active = () =>
      webPlugin.activityGroups?.find((group) => group.name === 'workflows')?.activeSource?.isActive('s1');

    driveChannel(channel!, 's1', { runs: [run] });
    expect(active()).toBe(true);

    driveChannel(channel!, 's1', { runs: [{ ...run, stale: true }] });
    expect(active()).toBe(false);

    driveChannel(channel!, 's1', { runs: [{ ...run, waiting: true }] });
    expect(active()).toBe(false);

    driveChannel(channel!, 's1', { runs: [{ ...run, executionState: 'paused' }] });
    expect(active()).toBe(false);

    driveChannel(channel!, 's1', { runs: [{ ...run, executionState: 'pause_requested' }] });
    expect(active()).toBe(false);

    driveChannel(channel!, 's1', { runs: [{ ...run, executionState: 'resume_requested' }] });
    expect(active()).toBe(false);

    driveChannel(channel!, 's1', {
      runs: [
        {
          ...run,
          stage: 'error',
          outcome: 'interrupted',
          errorMessage: 'Workflow interrupted by SIGTERM during execution',
          finishedAt: '2026-04-12T10:05:00Z',
        },
      ],
    });
    expect(active()).toBe(false);
    const rendered = renderPlugin(activitySection()!.component!, slotPropsFixture({ sessionId: 's1' }).props);
    expect(rendered.error).toBeUndefined();
    expect(rendered.includes('blog-writing')).toBe(true);
  });

  it('mounts the launcher overlay closed', () => {
    const rendered = renderPlugin(overlay()!.component!, slotPropsFixture({ sessionId: 's1' }).props);
    expect(rendered.error).toBeUndefined();
  });

  it('renders every surface with nothing focused', () => {
    // The host holds sessionId null before anything is focused and after the
    // last session closes, and every component is mounted in both states.
    const { props } = slotPropsFixture({ sessionId: null });

    const faces = webPlugin.dockFaces ?? [];
    // A data fill renders nothing itself; its owner draws it, covered by its own test below.
    const fills = (webPlugin.fills ?? []).filter((fill) => fill.data === undefined);
    for (const surface of [...(webPlugin.tabs ?? []), ...faces, ...fills]) {
      const component = 'panel' in surface ? surface.panel : surface.component;
      const id = 'id' in surface ? surface.id : 'unknown';
      expect(renderPlugin(component!, props).error, id).toBeUndefined();
    }
  });

  it('draws the Artifacts Workflows section from the session run store', () => {
    const channel = webPlugin.channels?.find((candidate) => candidate.channel === 'workflow_runs');
    driveChannel(channel!, 's1', {
      runs: [
        { ...run, workflowPath: 'blog-writing.workflow.yml', jobs: [{ ...run.jobs[0], artifacts: ['draft.md'] }] },
      ],
    });
    const fill = webPlugin.fills?.find((candidate) => candidate.slot === 'artifacts.source');
    const { panel } = fill!.data as { panel: ComponentType<Record<string, unknown>> };
    const item = { path: 'workflows/repo/blog-writing-4/draft.md', name: 'draft.md', size: 1, modifiedAt: 0 };
    const rendered = renderPlugin(panel, {
      sessionId: 's1',
      items: [item],
      query: '',
      now: 0,
      Group: ({ title, children }: { title: string; children: ReactNode }) => createElement('div', { title }, children),
      Tile: () => null,
      Row: ({ label, badge }: { label: string; badge?: ReactNode }) =>
        createElement('div', { 'data-row': label }, badge),
    });
    expect(rendered.error).toBeUndefined();
    expect(rendered.html).toContain('data-row="Draft"');
    expect(rendered.includes('Writing')).toBe(true);
    expect(rendered.includes('Running')).toBe(true);
  });

  it('renders every tool it claims, in each state the host sends', () => {
    const claimed = webPlugin.toolRenderers?.flatMap(({ tools, message }) =>
      tools.map((tool) => [tool, message] as const),
    );
    expect(claimed?.length).toBeGreaterThan(0);
    expect(claimed?.map(([tool]) => tool)).toContain('workflow_tools');
    expect(claimed?.map(([tool]) => tool)).toContain('workflow_requirements');

    for (const [toolName, message] of claimed ?? []) {
      // result is null until the tool produces output, partial while it runs,
      // and final afterwards; a renderer has to survive all three.
      const pending = toolMessagePropsFixture({ toolName, running: true });
      const failed = toolMessagePropsFixture({
        toolName,
        isError: true,
        output: 'the launcher is unavailable',
        result: { content: [{ type: 'text', text: 'the launcher is unavailable' }], details: undefined },
      });
      expect(renderPlugin(message, pending.props).error, `${toolName} pending`).toBeUndefined();
      expect(renderPlugin(message, failed.props).error, `${toolName} failed`).toBeUndefined();
    }
  });

  it('rejects a malformed channel payload at the parse gate', () => {
    for (const channel of webPlugin.channels ?? []) {
      expect(driveChannel(channel, 's1', 'junk').accepted, channel.channel).toBe(false);
    }
  });

  it('runs each leader binding that acts on the client', () => {
    const fixture = slotPropsFixture({ sessionId: 's1' });
    const context = {
      sessionId: 's1',
      openTab: fixture.props.openTab,
      openTransientTab: fixture.props.openTransientTab,
      sendSessionFrame: fixture.props.sendSessionFrame,
    };
    const runnable = webPlugin.leaderBindings?.filter((binding) => 'run' in binding) ?? [];

    for (const binding of runnable) {
      if ('run' in binding) binding.run(context);
    }

    expect(runnable.map((binding) => binding.id)).toEqual(['po-workflow.catalog']);
    // SPC w l opens the catalog over the session; no binding opens a tab.
    expect(fixture.actions).toEqual([]);
    expect(catalog.select(catalog.store.state, 's1').open).toBe(true);
    expect(webPlugin.leaderBindings?.map((binding) => binding.path.at(-1)?.key)).toEqual(['l']);
  });
});
