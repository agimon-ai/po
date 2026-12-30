import type { BrainHealth, BrainLatentGraph, BrainProposals } from '../../../../../../types/apiRoutes';

/** Rows each list shows on a phone before it says how many more exist. */
export const BRAIN_SUMMARY_LIST_LIMIT = 5;
/** Recent proposals shown; the full list stays in code mode and the web Brain page. */
export const BRAIN_SUMMARY_PROPOSAL_LIMIT = 3;
/** A diff preview is bounded in lines and in characters per line. */
export const BRAIN_SUMMARY_DIFF_LINES = 12;
export const BRAIN_SUMMARY_DIFF_WIDTH = 120;

export interface BrainSummaryFailure {
  /** The package the diagnostic names, when it names one. */
  readonly packageName?: string;
  readonly message: string;
}
export interface BrainSummaryCapability {
  readonly id: string;
  readonly label: string;
  readonly kind: string;
  readonly active: boolean;
  readonly requestable: boolean;
}
export interface BrainSummaryKindCount {
  readonly kind: string;
  readonly active: number;
  readonly latent: number;
}
export interface BrainSummaryProposal {
  readonly id: string;
  readonly path: string;
  readonly target: string;
  readonly state: string;
  readonly gap: string;
  readonly createdAt: string;
  readonly diff: readonly string[];
  readonly hiddenLines: number;
}
export interface BrainSummaryView {
  readonly ready: boolean;
  readonly failures: readonly BrainSummaryFailure[];
  readonly latentAvailable: boolean;
  readonly storeAvailable: boolean;
  readonly sources: number;
  readonly active: number;
  readonly requestable: number;
  readonly total: number;
  readonly kinds: readonly BrainSummaryKindCount[];
  readonly capabilities: readonly BrainSummaryCapability[];
  readonly hiddenCapabilities: number;
  readonly proposals: readonly BrainSummaryProposal[];
}
/** What the container hands the view: health is required, latent and proposals are absent when the host lacks them. */
export interface BrainSummaryInput {
  readonly health: BrainHealth;
  readonly latent?: BrainLatentGraph;
  readonly proposals?: BrainProposals;
}

const PACKAGE_NAME = /@[\w.-]+\/[\w.-]+/u;
// The store already redacts; this is a second pass so a preview never shows an obvious credential.
const SECRET = /((?:api[_-]?key|token|secret|password|passwd|authorization|bearer)["']?\s*[:=]\s*["']?)[^\s"',]+/giu;

export function redactDiffLine(line: string): string {
  const redacted = line.replace(SECRET, '$1[redacted]');
  return redacted.length > BRAIN_SUMMARY_DIFF_WIDTH ? `${redacted.slice(0, BRAIN_SUMMARY_DIFF_WIDTH - 1)}…` : redacted;
}

export function diffPreview(diff: string): { lines: string[]; hidden: number } {
  const all = diff.split('\n').filter((line, index, lines) => line !== '' || index < lines.length - 1);
  return {
    lines: all.slice(0, BRAIN_SUMMARY_DIFF_LINES).map(redactDiffLine),
    hidden: Math.max(0, all.length - BRAIN_SUMMARY_DIFF_LINES),
  };
}

export function brainSummaryView({ health, latent, proposals }: BrainSummaryInput): BrainSummaryView {
  const failures = health.skills.diagnostics.map((message) => {
    const packageName = PACKAGE_NAME.exec(message)?.[0];
    return packageName === undefined ? { message } : { packageName, message };
  });
  const capabilities: BrainSummaryCapability[] = (latent?.nodes ?? [])
    .filter((node) => node.latentKind !== undefined)
    .map((node) => ({
      id: node.id,
      label: node.label,
      kind: node.latentKind ?? 'latent',
      active: node.active === true,
      requestable: node.active !== true && node.approvable === true,
    }));
  const kinds = new Map<string, { active: number; latent: number }>();
  for (const capability of capabilities) {
    const count = kinds.get(capability.kind) ?? { active: 0, latent: 0 };
    if (capability.active) count.active += 1;
    else count.latent += 1;
    kinds.set(capability.kind, count);
  }
  // Requestable first, then active, then the rest; by label within each, so the list is stable.
  const rank = (capability: BrainSummaryCapability) => (capability.requestable ? 0 : capability.active ? 1 : 2);
  const sorted = [...capabilities].sort((a, b) => rank(a) - rank(b) || a.label.localeCompare(b.label));
  const recent = [...(proposals?.proposals ?? [])]
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, BRAIN_SUMMARY_PROPOSAL_LIMIT)
    .map((proposal) => {
      const preview = diffPreview(proposal.diff);
      return {
        id: proposal.proposalId,
        path: proposal.path,
        target: proposal.target,
        state: proposal.state,
        gap: proposal.gap,
        createdAt: proposal.createdAt,
        diff: preview.lines,
        hiddenLines: preview.hidden,
      };
    });
  return {
    ready: health.skills.ready,
    failures,
    latentAvailable: health.latent.available,
    storeAvailable: health.store.available,
    sources: health.latent.sources,
    active: capabilities.filter((capability) => capability.active).length,
    requestable: capabilities.filter((capability) => capability.requestable).length,
    total: capabilities.length,
    kinds: [...kinds.entries()]
      .map(([kind, count]) => ({ kind, ...count }))
      .sort((a, b) => a.kind.localeCompare(b.kind)),
    capabilities: sorted.slice(0, BRAIN_SUMMARY_LIST_LIMIT),
    hiddenCapabilities: Math.max(0, sorted.length - BRAIN_SUMMARY_LIST_LIMIT),
    proposals: recent,
  };
}
