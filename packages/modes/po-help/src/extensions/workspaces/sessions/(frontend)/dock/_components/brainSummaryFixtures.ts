import type { BrainHealth, BrainLatentGraph, BrainProposals } from '../../../../../../types/apiRoutes';

/** Fixed data for the BrainSummary stories and tests: no clocks, no randomness. */
export const brainHealthyFixture: BrainHealth = {
  skills: { revision: 14, ready: true, diagnostics: [] },
  latent: { available: true, sources: 3, offers: 7 },
  store: { available: true },
};

export const brainFailingFixture: BrainHealth = {
  skills: {
    revision: 15,
    ready: true,
    diagnostics: [
      '@agimon-ai/po-auth-server failed to load: its server plugin threw while registering auth routes.',
      'help-how-to-sandbox requires help-how-to-config, which this session does not have.',
    ],
  },
  latent: { available: true, sources: 2, offers: 3 },
  store: { available: false },
};

export const brainEmptyHealthFixture: BrainHealth = {
  skills: { revision: 1, ready: true, diagnostics: [] },
  latent: { available: true, sources: 0, offers: 0 },
  store: { available: true },
};

const node = (
  id: string,
  label: string,
  latentKind: NonNullable<BrainLatentGraph['nodes'][number]['latentKind']>,
  active: boolean,
  approvable = false,
): BrainLatentGraph['nodes'][number] => ({ id, label, role: 'latent', detail: '', latentKind, active, approvable });

export const brainLatentFixture: BrainLatentGraph = {
  kind: 'latent',
  nodes: [
    node('mode:help', 'help', 'mode', true),
    node('mode:design', 'design', 'mode', false, true),
    node('mode:review', 'review', 'mode', false, true),
    node('catalog-plugin:po-git', 'po-git', 'catalog-plugin', true),
    node('catalog-plugin:po-calendar', 'po-calendar', 'catalog-plugin', false),
    node('domain:calendar', 'calendar', 'domain', false, true),
    node('namespace:selfImprove', 'selfImprove', 'namespace', true),
  ],
  links: [],
};

export const brainSmallLatentFixture: BrainLatentGraph = {
  kind: 'latent',
  nodes: [node('mode:help', 'help', 'mode', true), node('mode:design', 'design', 'mode', false, true)],
  links: [],
};

const proposal = (
  proposalId: string,
  path: string,
  state: BrainProposals['proposals'][number]['state'],
  createdAt: string,
  diff: string,
): BrainProposals['proposals'][number] => ({
  proposalId,
  sessionId: 'session-fixture',
  target: 'skill',
  path,
  gap: 'The agent kept asking how to select a preset before reading the preset guide.',
  rationale: 'Point at the preset guide from the config guide.',
  verification: 'Ask for a preset change in a new session.',
  state,
  beforeHash: '',
  afterSha256: 'fixture',
  diff,
  createdAt,
  outcomes: [],
});

export const brainProposalsFixture: BrainProposals = {
  proposals: [
    proposal(
      'p-1',
      'skills/help-how-to-config/SKILL.md',
      'applied',
      '2026-03-04T09:12:00.000Z',
      [
        '--- a/skills/help-how-to-config/SKILL.md',
        '+++ b/skills/help-how-to-config/SKILL.md',
        '@@ -4,3 +4,4 @@',
        ' ## Presets',
        '-See the docs.',
        '+Read help-how-to-preset before changing presets.',
        '+api_key: [redacted]',
      ].join('\n'),
    ),
    proposal(
      'p-2',
      'skills/help-how-to-preset/SKILL.md',
      'pending',
      '2026-03-05T10:00:00.000Z',
      [
        '--- a/skills/help-how-to-preset/SKILL.md',
        '+++ b/skills/help-how-to-preset/SKILL.md',
        ...Array.from({ length: 16 }, (_, index) => `+Line ${String(index + 1)} of the new preset guide.`),
      ].join('\n'),
    ),
  ],
};
