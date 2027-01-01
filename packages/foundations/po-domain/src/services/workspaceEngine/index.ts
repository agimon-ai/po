import { domainNamesOf, type DomainManifest } from '@agimon-ai/po-config/domains';
import { createWorkspaceSourceReader } from '@agimon-ai/po-config/layeredConfig';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { normalizeDomainNames, splitDomains } from '../domainText';
import { makePluginContent, type PluginContent } from '../pluginMaterializer/content';
const DOMAIN_SELECTION_KIND = 'po-domains-selection';
const DOMAIN_SELECTION_VERSION = 1;

/** Full-set web replies share the string transport with legacy single-toggle labels. */
function domainSelectionReply(answer: string): string[] | null {
  if (!answer.trimStart().startsWith('{')) return null;
  const reply: unknown = JSON.parse(answer);
  if (
    typeof reply !== 'object' ||
    reply === null ||
    !('kind' in reply) ||
    reply.kind !== DOMAIN_SELECTION_KIND ||
    !('version' in reply) ||
    reply.version !== DOMAIN_SELECTION_VERSION ||
    !('domains' in reply) ||
    !Array.isArray(reply.domains) ||
    !reply.domains.every((name: unknown): name is string => typeof name === 'string')
  ) {
    throw new Error('Invalid domains selection reply');
  }
  return reply.domains;
}

export interface DomainEngine {
  readonly content: PluginContent;
  readonly domains: ReturnType<typeof createWorkspaceSourceReader>;
  readonly splitDomains: typeof splitDomains;
  readonly domainSelectionReply: typeof domainSelectionReply;
  readonly normalizeDomainNames: typeof normalizeDomainNames;
  readonly names: (manifest: DomainManifest) => readonly string[];
}
export const WorkspaceEngine = defineServiceContract<DomainEngine>()('po/domain-engine', {
  scope: 'workspace',
  description: 'Parse domain selections and index admitted domain and alias names.',
});

export const makeWorkspaceEngine = Effect.sync((): DomainEngine => {
  // Only these keys affect domainNamesOf. Never retain the domain manifest or selection.
  let last: { key: string; names: readonly string[] } | undefined;
  return {
    content: makePluginContent(),
    domains: createWorkspaceSourceReader(),
    splitDomains,
    domainSelectionReply,
    normalizeDomainNames,
    names(manifest) {
      const key = JSON.stringify([Object.keys(manifest.domains), Object.keys(manifest.aliases)]);
      if (last?.key !== key) last = { key, names: Object.freeze(domainNamesOf(manifest)) };
      return last.names;
    },
  };
});
