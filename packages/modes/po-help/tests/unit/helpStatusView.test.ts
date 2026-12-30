import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { describe, expect, it } from 'vitest';

import {
  helpFigures,
  helpHasDetail,
  helpHeadline,
  helpStateNote,
  helpToolView,
} from '../../src/extensions/workspaces/sessions/(frontend)/tool/_lib/helpStatusView';
import { serverHelpStatus } from '../../src/services/helpStatus';

const json = (value: unknown) => JSON.stringify(value, null, 2);

describe('helpToolView', () => {
  it('reads a help_status report and skips malformed entries', () => {
    const view = helpToolView(
      json({
        activation: 'degraded',
        counts: { skills: 7, tools: 'three' },
        skills: [
          { name: 'help-how-to-config', source: '@agimon-ai/po-help', active: true, description: 'Configure Po.' },
          { source: 'x' },
          'bad',
        ],
        tools: [],
        diagnostics: [{ source: '@fixture/missing', code: 'HELP_UNAVAILABLE' }, { source: 'no-code' }],
        packages: [{ packageName: '@acme/pkg', stage: 'load', reason: 'boom', previous: 'none' }, {}],
        truncated: true,
      }),
    );
    expect(view).toEqual({
      kind: 'status',
      activation: 'degraded',
      skillCount: 7,
      skills: [
        { name: 'help-how-to-config', source: '@agimon-ai/po-help', active: true, description: 'Configure Po.' },
      ],
      tools: [],
      diagnostics: [{ code: 'HELP_UNAVAILABLE', source: '@fixture/missing' }],
      packages: [{ packageName: '@acme/pkg', stage: 'load', reason: 'boom' }],
      truncated: true,
    });
    if (view.kind !== 'status') throw new Error('expected a status report');
    expect(helpHeadline(view)).toBe('Help degraded');
    expect(helpFigures(view)).toEqual([
      { label: 'Skills', value: '7', tone: 'text' },
      { label: 'Diagnostics', value: '1', tone: 'warning' },
      { label: 'Failed packages', value: '1', tone: 'error' },
    ]);
    expect(helpHasDetail(view)).toBe(true);
  });

  it('keeps one row per Help skill declaration, with its own optional description', () => {
    const skill = {
      name: 'help-how-to-config',
      kind: 'skill' as const,
      when: PO_HELP_WHEN,
      active: true,
      discoverable: true,
    };
    const report = serverHelpStatus(
      {
        revision: 1,
        ready: true,
        capabilities: [
          { ...skill, source: '@test/current', description: 'Configure Po.' },
          { ...skill, source: '@test/legacy', active: false, description: 'Configure an older version.' },
          { ...skill, source: '@test/undocumented', active: false },
        ],
      },
      true,
    );
    const view = helpToolView(json(report));
    if (view.kind !== 'status') throw new Error('expected a status report');
    expect(view.skillCount).toBe(1);
    expect(view.skills).toEqual([
      { name: skill.name, source: '@test/current', active: true, description: 'Configure Po.' },
      { name: skill.name, source: '@test/legacy', active: false, description: 'Configure an older version.' },
      { name: skill.name, source: '@test/undocumented', active: false },
    ]);
  });

  it('notes the states with nothing to count', () => {
    const inactive = helpToolView(json({ activation: 'inactive', counts: { skills: 0, tools: 0 } }));
    if (inactive.kind !== 'status') throw new Error('expected a status report');
    expect(helpHeadline(inactive)).toBe('Help off');
    expect(helpFigures(inactive)).toEqual([]);
    expect(helpStateNote(inactive)).toBe('Help mode is off in this session.');
    expect(helpHasDetail(inactive)).toBe(false);

    const activating = helpToolView(json({ activation: 'activating', counts: { skills: null, tools: 1 } }));
    if (activating.kind !== 'status') throw new Error('expected a status report');
    expect(helpHeadline(activating)).toBe('Help activating');
    expect(helpFigures(activating)).toEqual([
      { label: 'Skills', value: 'pending', tone: 'text' },
      { label: 'Tools', value: '1', tone: 'text' },
    ]);
  });

  it('reads a diagnose_setup report', () => {
    const view = helpToolView(
      json({
        appliedSelection: { preset: 'coding', domains: ['design', 3], profile: 'work' },
        status: 'issues-found',
        checks: [
          { area: 'config.yaml', status: 'passed', problemCount: 0, guidance: 'help-how-to-config' },
          { area: 'domains.yaml', status: 'failed', problemCount: 2, guidance: 'help-how-to-domain' },
          { status: 'failed' },
        ],
        skipped: ['global web build'],
        limitations: 'Saved configuration only.',
      }),
    );
    if (view.kind !== 'setup') throw new Error('expected a setup report');
    expect(view.domains).toEqual(['design']);
    expect(view.checks).toHaveLength(2);
    expect(helpHeadline(view)).toBe('1 area failed');
    expect(helpFigures(view)).toEqual([
      { label: 'Checks passed', value: '1/2', tone: 'text' },
      { label: 'Failed', value: '1', tone: 'error' },
      { label: 'Skipped', value: '1', tone: 'warning' },
    ]);
  });

  it('summarises a passing setup and an active report', () => {
    const passed = helpToolView(json({ status: 'checks-passed', checks: [] }));
    if (passed.kind !== 'setup') throw new Error('expected a setup report');
    expect(helpHeadline(passed)).toBe('Checks passed');
    expect(helpHasDetail(passed)).toBe(false);
    expect(helpFigures(passed)).toEqual([
      { label: 'Checks passed', value: '0/0', tone: 'text' },
      { label: 'Failed', value: '0', tone: 'text' },
    ]);

    const issues = helpToolView(json({ status: 'issues-found', skipped: ['web build'] }));
    if (issues.kind !== 'setup') throw new Error('expected a setup report');
    expect(helpHeadline(issues)).toBe('Issues found');
    expect(helpHasDetail(issues)).toBe(true);

    const active = helpToolView(json({ activation: 'active', counts: { skills: 1, tools: 2 } }));
    if (active.kind !== 'status') throw new Error('expected a status report');
    expect(helpStateNote(active)).toBeUndefined();
    expect(helpHasDetail(active)).toBe(false);
    expect(helpFigures(active)).toEqual([
      { label: 'Skills', value: '1', tone: 'text' },
      { label: 'Tools', value: '2', tone: 'text' },
    ]);

    const activating = helpToolView(json({ activation: 'activating' }));
    if (activating.kind !== 'status') throw new Error('expected a status report');
    expect(helpStateNote(activating)).toBe('Skills are counted once the session is ready.');
    expect(helpFigures(activating)).toEqual([{ label: 'Skills', value: 'pending', tone: 'text' }]);
  });

  it('keeps raw lines for output that is not a report', () => {
    expect(helpToolView('[1, 2]')).toEqual({ kind: 'text', lines: ['[1, 2]'] });
    expect(helpToolView('Help mode is not active.\n\nTry again.')).toEqual({
      kind: 'text',
      lines: ['Help mode is not active.', 'Try again.'],
    });
    expect(helpToolView(json({ activation: 'sideways' }))).toEqual({
      kind: 'text',
      lines: json({ activation: 'sideways' }).split('\n'),
    });
  });
});

it('translates report labels without changing raw diagnostics or protocol states', () => {
  const view = helpToolView(JSON.stringify({ activation: 'degraded', diagnostics: [{ code: 'KEEP_RAW' }] }));
  if (view.kind !== 'status') throw new Error('expected status');
  expect(helpHeadline(view, (key, fallback) => (key === 'help.ui.helpDegraded' ? '帮助功能受限' : fallback))).toBe(
    '帮助功能受限',
  );
  expect(view.activation).toBe('degraded');
  expect(view.diagnostics[0]?.code).toBe('KEEP_RAW');
});
