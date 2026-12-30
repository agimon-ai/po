import { registerLocaleCatalog, resetLocaleForTests, setLocale, t } from '@agimon-ai/po-core/web';
import { afterEach, describe, expect, it } from 'vitest';

afterEach(resetLocaleForTests);

import {
  artifactMoveActivity,
  artifactMoveSummary,
} from '../../src/extensions/workspaces/sessions/(frontend)/tool/_lib/artifactMoveActivity';

const call = (overrides: Partial<Parameters<typeof artifactMoveActivity>[0]> = {}) => ({
  toolName: 'artifacts_move_to_space',
  args: { path: 'out/report.md', space: 'team' },
  result: null,
  running: false,
  isError: false,
  ...overrides,
});

describe('artifact move lines in the conversation', () => {
  it('names the file and the space, Personal by default', () => {
    expect(artifactMoveActivity(call(), t)).toEqual(['Moved report.md → team']);
    expect(artifactMoveActivity(call({ args: { path: 'report.md' } }), t)).toEqual(['Moved report.md → Personal']);
    expect(artifactMoveSummary('artifacts_move_to_space', {}, t)).toBe('artifact → Personal');
  });

  it('localizes move copy without translating file names or explicit space IDs', () => {
    registerLocaleCatalog('zh-CN', {
      'artifact.ui.moved': '已移动 {summary}{notice}',
      'artifact.ui.copyKept': '（已保留会话副本）',
      'artifact.ui.artifactFallback': '产物',
      'space.ui.personal': '个人',
    });
    setLocale('zh-CN');
    expect(artifactMoveSummary('artifacts_move_to_space', {}, t)).toBe('产物 → 个人');
    expect(artifactMoveActivity(call({ args: { path: 'out/Personal.md', space: 'team' } }), t)).toEqual([
      '已移动 Personal.md → team',
    ]);
    expect(
      artifactMoveActivity(call({ result: { content: [], details: { partial: 'Original result content' } } }), t),
    ).toEqual(['已移动 report.md → team（已保留会话副本）']);
  });

  it('says when the session copy was kept', () => {
    const result = { content: [], details: { path: 'p', reference: 'r', partial: 'copy failed' } };
    expect(artifactMoveActivity(call({ result }), t)).toEqual(['Moved report.md → team (session copy kept)']);
  });

  it('stays compact while running, on failure and without a path', () => {
    expect(artifactMoveActivity(call({ running: true }), t)).toEqual([]);
    expect(artifactMoveActivity(call({ isError: true }), t)).toEqual([]);
    expect(artifactMoveActivity(call({ args: {} }), t)).toEqual([]);
  });
});
