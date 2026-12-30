import { SESSION_MCP_EXTRA_TOOLS, type SessionToolSurfaceSnapshot } from '@agimon-ai/po-core/sessionMcpContract';

/** Remote agents see `${prefix}_${name}`; grants, baselines, and history keep internal names. */
export function sessionMcpWireName(prefix: string | undefined, name: string): string {
  return prefix === undefined ? name : `${prefix}_${name}`;
}

interface SessionMcpCatalogGrant {
  readonly scope: 'session' | 'restricted';
  readonly tools: readonly string[];
  readonly skills: readonly string[];
}

export function grantedSessionMcpWrappers(grant: SessionMcpCatalogGrant): typeof SESSION_MCP_EXTRA_TOOLS {
  return grant.scope === 'session'
    ? SESSION_MCP_EXTRA_TOOLS
    : SESSION_MCP_EXTRA_TOOLS.filter((tool) => grant.tools.includes(tool.name));
}

/** Project only the active transport surface, never the local declaration inventory. */
export function projectSessionMcpSurface(
  snapshot: SessionToolSurfaceSnapshot,
  grant: SessionMcpCatalogGrant,
  includeChildTools: boolean,
) {
  const toolNames = new Set(grant.tools);
  const skillNames = new Set(grant.skills);
  const tools = snapshot.tools.filter(
    (tool) =>
      (grant.scope === 'session' || toolNames.has(tool.name)) &&
      (includeChildTools || (tool.name !== 'rename_thread' && tool.name !== 'show_session')),
  );
  const resourceUris = new Set(tools.map((tool) => tool._meta?.ui?.resourceUri));
  return {
    snapshot,
    tools,
    skills: grant.scope === 'session' ? snapshot.skills : snapshot.skills.filter((skill) => skillNames.has(skill.name)),
    uiResources: (snapshot.uiResources ?? []).filter((resource) => resourceUris.has(resource.uri)),
  };
}
