import { describe, expect, it } from 'vitest';

import {
  COMPUTER_TOOL_COLLAPSED_LINES,
  computerActionCallParts,
  computerExecCallSummary,
  computerExecPathParts,
  computerResultHidden,
  computerResultView,
  computerRoleWords,
  computerToolTitle,
} from '../../src/extensions/workspaces/sessions/(frontend)/tool/_lib/computerToolView';

const json = (value: unknown) => [{ type: 'text', text: JSON.stringify(value) }];

const OBSERVATION = {
  applicationName: 'Numbers',
  windowTitle: 'Quarterly report',
  elements: [
    { ref: 'e1', role: 'AXButton', label: 'Save', enabled: true, secure: false },
    { ref: 'e2', role: 'AXStaticText', value: 'saved 14:32', enabled: false, secure: false },
    { ref: 'e3', role: 'AXSecureTextField', enabled: true, secure: true },
    { role: 'AXRow', label: 'no ref, dropped' },
    'not an element',
  ],
};

describe('the shared computer tool view', () => {
  it('summarises the calls', () => {
    expect(computerActionCallParts({ kind: 'press', elementRef: 'button:Save' })).toEqual(['press', 'button:Save']);
    expect(computerActionCallParts({ elementRef: 'button:Save' })).toEqual(['button:Save']);
    expect(computerActionCallParts({ kind: 7, elementRef: null })).toEqual([]);
    expect(computerToolTitle('computer_action')).toBe('Computer action');
    expect(computerToolTitle('computer_state')).toBe('Inspect approved target');
    expect(computerToolTitle('computer_targets')).toBe('List windows');
    expect(computerToolTitle('computer_request')).toBe('Request control');
    expect(computerToolTitle('other_tool')).toBe('other_tool');
    expect(computerExecCallSummary({ scriptPath: 'scripts/export.ts' })).toBe('scripts/export.ts');
    expect(computerExecCallSummary({})).toBe('');
    expect(computerExecPathParts('a/b/export.ts')).toEqual({ folder: 'a/b/', name: 'export.ts' });
    expect(computerExecPathParts('export.ts')).toEqual({ folder: '', name: 'export.ts' });
    expect(COMPUTER_TOOL_COLLAPSED_LINES).toBe(8);
  });

  it('puts AX roles in words', () => {
    expect(computerRoleWords('AXSecureTextField')).toBe('secure text field');
    expect(computerRoleWords('button')).toBe('button');
  });

  it('parses an observation, dropping the screenshot and malformed elements', () => {
    const view = computerResultView([
      ...json({ ...OBSERVATION, nextOffset: 3, screenshotArtifact: 'artifact:shot.png' }),
      { type: 'image', mimeType: 'image/png', data: 'x' },
    ]);
    expect(view).toEqual({
      kind: 'observation',
      observation: {
        applicationName: 'Numbers',
        windowTitle: 'Quarterly report',
        elements: [
          { ref: 'e1', role: 'button', label: 'Save', enabled: true, secure: false },
          { ref: 'e2', role: 'static text', label: 'saved 14:32', enabled: false, secure: false },
          { ref: 'e3', role: 'secure text field', label: '', enabled: true, secure: true },
        ],
        truncated: true,
        nextOffset: 3,
        screenshotArtifact: 'artifact:shot.png',
      },
    });
    expect(computerResultHidden(view)).toBe(0);
  });

  it('parses a script run into figures, fields and logs', () => {
    const view = computerResultView(
      json({
        result: { file: 'report.csv', rows: 412, sheets: ['Q1'], meta: { a: 1, b: 2 }, gone: null },
        observation: OBSERVATION,
        logs: ['one', 'two', 'three', 'four', 5],
        metrics: { actions: 4, observations: 3, durationMs: 3420, outputBytes: 10 },
      }),
    );
    expect(view.kind).toBe('run');
    if (view.kind !== 'run') return;
    expect(view.run.fields).toEqual([
      { key: 'file', value: 'report.csv' },
      { key: 'rows', value: '412' },
      { key: 'sheets', value: '1 item' },
      { key: 'meta', value: '2 fields' },
      { key: 'gone', value: 'none' },
    ]);
    expect(view.run.logs).toEqual(['one', 'two', 'three', 'four']);
    expect(view.run).toMatchObject({ actions: 4, observations: 3, duration: '3.4s' });
    expect(view.run.observation?.applicationName).toBe('Numbers');
    expect(computerResultHidden(view)).toBe(1);
    const scalar = computerResultView(json({ result: true, logs: [] }));
    expect(scalar.kind === 'run' && scalar.run.fields).toEqual([{ key: 'result', value: 'true' }]);
  });

  it('parses action outcomes and script failures', () => {
    expect(computerResultView(json({ applied: true }))).toEqual({ kind: 'applied' });
    expect(computerResultView(json({ launched: true, applicationName: 'Numbers', bundleId: 'com.x' }))).toEqual({
      kind: 'launched',
      applicationName: 'Numbers',
      bundleId: 'com.x',
    });
    expect(computerResultView(json({ error: 'gone', completedActions: 2, outcomeUncertain: true }))).toEqual({
      kind: 'failure',
      failure: { reason: 'gone', completedActions: 2, outcomeUncertain: true },
    });
  });

  it('falls back to text lines when the result is not JSON it knows', () => {
    const plain = computerResultView([{ type: 'text', text: 'not json\r\nsecond\n\n' }]);
    expect(plain).toEqual({ kind: 'text', lines: ['not json', 'second'] });
    expect(computerResultView(json({ something: 'else' }))).toEqual({
      kind: 'text',
      lines: ['{"something":"else"}'],
    });
    const long = computerResultView([{ type: 'text', text: Array.from({ length: 10 }, String).join('\n') }]);
    expect(computerResultHidden(long)).toBe(2);
    expect(computerResultView([])).toEqual({ kind: 'text', lines: [] });
  });
});
