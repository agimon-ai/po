import { describe, expect, it } from 'vitest';

import {
  networkActivity,
  networkGroupBadge,
  networkSummary,
} from '../../src/extensions/workspaces/sessions/(frontend)/tool/_lib/networkActivity';

const call = (toolName: string, args: Record<string, unknown>, isError = false, result?: unknown) =>
  networkActivity({ toolName, args, result, isError });

describe('network lines in the conversation', () => {
  it('shows who a message went to and what it said', () => {
    expect(call('network.send', { to: 'docs', text: 'ship it' })).toEqual(['→ docs "ship it"']);
    expect(call('network.ask', { to: 'docs', text: 'ready?' })).toEqual(['→ docs asks "ready?"']);
    expect(call('network.reply', { requestId: 'r1', text: 'yes' })).toEqual(['Replied "yes"']);
    expect(networkSummary('network.ask', { to: 'docs' })).toBe('ask docs');
  });

  it('clips a long message to one line and keeps errors or empty text compact', () => {
    const [line] = call('network.send', { to: 'docs', text: `${'word '.repeat(40)}\nmore` });
    expect(line).toMatch(/^→ docs "word word.*…"$/);
    expect(line).not.toContain('\n');
    expect(call('network.send', { to: 'docs', text: 'x' }, true)).toEqual([]);
    expect(call('network.send', { to: 'docs' })).toEqual([]);
  });

  it('prefers operation-captured peer names and formats compact group badges for 390px headers', () => {
    const singleGroupResult = {
      details: { deliveryId: 'd1', to: 'sess-7f8a9b', toName: 'Release Assistant', sharedGroups: ['ops'] },
    };
    expect(networkSummary('network.send', { to: 'sess-7f8a9b' }, singleGroupResult)).toBe('send Release Assistant');
    expect(networkSummary('network.reply', { requestId: 'r1' }, singleGroupResult)).toBe('reply Release Assistant');
    expect(networkGroupBadge(singleGroupResult)).toBe('ops');
    expect(call('network.send', { to: 'sess-7f8a9b', text: 'Deployed' }, false, singleGroupResult)).toEqual([
      '→ Release Assistant [ops] "Deployed"',
    ]);
    expect(call('network.reply', { requestId: 'r1', text: 'Done' }, false, singleGroupResult)).toEqual([
      'Replied to Release Assistant [ops] "Done"',
    ]);

    const multiGroupResult = {
      details: { to: 'sess-2', toName: 'QA', sharedGroups: ['ops\ninjected', 'release', 'platform'] },
    };
    expect(networkGroupBadge(multiGroupResult)).toBe('ops injected +2');
    expect(networkGroupBadge({ details: { to: 'sess-3' } })).toBeUndefined();
  });
});
