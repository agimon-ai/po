import { describe, expect, it } from 'vitest';

import {
  brainEmptyHealthFixture,
  brainFailingFixture,
  brainHealthyFixture,
  brainLatentFixture,
  brainProposalsFixture,
} from '../../src/extensions/workspaces/sessions/(frontend)/dock/_components/brainSummaryFixtures';
import {
  BRAIN_SUMMARY_DIFF_LINES,
  BRAIN_SUMMARY_DIFF_WIDTH,
  BRAIN_SUMMARY_LIST_LIMIT,
  brainSummaryView,
  diffPreview,
  redactDiffLine,
} from '../../src/extensions/workspaces/sessions/(frontend)/dock/_lib/brainSummaryView';

describe('brainSummaryView', () => {
  it('counts capabilities by kind and lists requestable ones first, bounded', () => {
    const view = brainSummaryView({
      health: brainHealthyFixture,
      latent: brainLatentFixture,
      proposals: brainProposalsFixture,
    });
    expect(view.failures).toEqual([]);
    expect(view).toMatchObject({ ready: true, total: 7, active: 3, requestable: 3, sources: 3 });
    expect(view.kinds).toEqual([
      { kind: 'catalog-plugin', active: 1, latent: 1 },
      { kind: 'domain', active: 0, latent: 1 },
      { kind: 'mode', active: 1, latent: 2 },
      { kind: 'namespace', active: 1, latent: 0 },
    ]);
    expect(view.capabilities).toHaveLength(BRAIN_SUMMARY_LIST_LIMIT);
    expect(view.capabilities.slice(0, 3).map((row) => row.label)).toEqual(['calendar', 'design', 'review']);
    expect(view.hiddenCapabilities).toBe(2);
  });

  it('surfaces package failures with the package name and the missing store', () => {
    const view = brainSummaryView({ health: brainFailingFixture });
    expect(view.failures[0]).toEqual({
      packageName: '@agimon-ai/po-auth-server',
      message: brainFailingFixture.skills.diagnostics[0],
    });
    expect(view.failures[1]?.packageName).toBeUndefined();
    expect(view.storeAvailable).toBe(false);
    expect(view.total).toBe(0);
    expect(view.proposals).toEqual([]);
  });

  it('orders proposals newest first with a bounded diff preview', () => {
    const view = brainSummaryView({ health: brainHealthyFixture, proposals: brainProposalsFixture });
    expect(view.proposals.map((proposal) => proposal.id)).toEqual(['p-2', 'p-1']);
    expect(view.proposals[0]?.diff).toHaveLength(BRAIN_SUMMARY_DIFF_LINES);
    expect(view.proposals[0]?.hiddenLines).toBe(6);
    expect(view.proposals[1]?.hiddenLines).toBe(0);
  });

  it('is empty, not failing, for an empty session', () => {
    const view = brainSummaryView({
      health: brainEmptyHealthFixture,
      latent: { kind: 'latent', nodes: [], links: [] },
    });
    expect(view).toMatchObject({ failures: [], total: 0, kinds: [], capabilities: [], proposals: [] });
  });
});

describe('diff preview', () => {
  it('redacts obvious credentials and truncates long lines', () => {
    expect(redactDiffLine('+token: abc123')).toBe('+token: [redacted]');
    expect(redactDiffLine('+API_KEY="sk-live-1"')).toBe('+API_KEY="[redacted]"');
    const long = redactDiffLine(`+${'x'.repeat(300)}`);
    expect(long).toHaveLength(BRAIN_SUMMARY_DIFF_WIDTH);
    expect(long.endsWith('…')).toBe(true);
  });

  it('drops only the trailing empty line', () => {
    expect(diffPreview('a\n\nb\n')).toEqual({ lines: ['a', '', 'b'], hidden: 0 });
  });
});
